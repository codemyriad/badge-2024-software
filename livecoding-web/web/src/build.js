// build.js — turning a project's native/<mod>.c files into <mod>.mpy
// artifacts the badge can import. Pure logic + fetch; no DOM.
//
// The compiled artifact for a given set of C sources is content-addressed:
// the key is sha256 over a canonical JSON of the module sources plus the
// toolchain id. Any change to a source, a header, the toolchain pin or the
// target invalidates the key — an artifact can never be reused across an
// ABI-relevant change.
//
// Providers, tried in order:
//   1. local cache        localStorage tlp.natmods.v1 (LRU, small — .mpy
//                         files are a few KB)
//   2. prebuilt static    natmods/<key>.json shipped with the site (build.sh
//                         precompiles the demo projects' modules)
//   3. compile endpoint   POST native-build/compile — answered by serve.py
//                         locally (docker + pinned IDF toolchain); absent on
//                         the static CDN deployment until the in-browser
//                         compiler lands.
//
// All providers speak the same response JSON:
//   {success, artifacts: {"fastcode.mpy": <base64>}, diagnostics: [...],
//    rawOutput, toolchain: {id, ...}}

import { cModules } from "./files.js";

// Bumping this string invalidates every cached/prebuilt artifact. It pins:
// target arch, .mpy format, MicroPython revision, toolchain container.
// MUST match native-build/build_natmod.py's TOOLCHAIN_ID — the two sides
// content-address artifacts identically (see artifactKey).
export const TOOLCHAIN_ID = "idf-v5.5.1+micropython-v1.28.0+xtensawin+mpy-6.3";

const CACHE_KEY = "tlp.natmods.v1";
const MAX_CACHED = 20;
const BUILD = typeof __BUILD_ID__ === "string" ? __BUILD_ID__ : "dev";

// --- request shape ------------------------------------------------------------

// The compile request for a project, or null when it has no C modules.
// Sources include the module's .c plus any native/<name>.h headers (headers
// are shared: every module sees all of native/).
export function buildRequest(files) {
  const mods = cModules(files);
  if (!mods.length) return null;
  const headers = {};
  for (const name of Object.keys(files)) {
    if (/^native\/[^/]+\.h$/.test(name)) headers[name] = files[name];
  }
  return {
    arch: "xtensawin",
    modules: mods.map(({ name, path }) => ({
      name,
      sources: { [path]: files[path], ...headers },
    })),
  };
}

// Canonical JSON: object keys sorted, no whitespace — must match
// native-build/build_natmod.py's canonicalization for prebuilt lookups.
export function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

// Byte-identical to build_natmod.py's request_hash(): sha256 over
// {"modules":[{name, sources(sorted)} sorted by name],"toolchainId":ID}
// serialized with sorted keys, compact separators, raw UTF-8.
export async function artifactKey(files) {
  const request = buildRequest(files);
  if (!request) return null;
  const modules = [...request.modules].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );
  const text = canonicalJson({ modules, toolchainId: TOOLCHAIN_ID });
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text)
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// --- artifact cache (localStorage) ---------------------------------------------

function readCache() {
  try {
    const raw = localStorage.getItem(CACHE_KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeCache(cache) {
  const keys = Object.keys(cache);
  if (keys.length > MAX_CACHED) {
    keys
      .sort((a, b) => (cache[a].at || 0) - (cache[b].at || 0))
      .slice(0, keys.length - MAX_CACHED)
      .forEach((k) => delete cache[k]);
  }
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(cache));
  } catch {
    /* quota/private mode: cache is an optimization only */
  }
}

export function getCachedBuild(key) {
  const entry = readCache()[key];
  return entry && entry.artifacts ? entry : null;
}

export function storeCachedBuild(key, response) {
  const cache = readCache();
  cache[key] = {
    artifacts: response.artifacts,
    toolchain: response.toolchain,
    at: Date.now(),
  };
  writeCache(cache);
}

// --- providers -------------------------------------------------------------------

async function fetchPrebuilt(key) {
  try {
    const r = await fetch(new URL(`natmods/${key}.json?b=${BUILD}`, document.baseURI));
    if (!r.ok) return null;
    const body = await r.json();
    return body && body.success && body.artifacts ? body : null;
  } catch {
    return null;
  }
}

// --- the in-browser compiler (clang.wasm in a dedicated worker) ----------------

const TOOLCHAIN_URL = "/toolchains/clang-xtensa-v1/MANIFEST.json";
let browserProbe = null; // {at, available}
let clangWorker = null;
let clangWorkerIdleTimer = null;
let compileSeq = 0;
const pendingCompiles = new Map(); // id -> {resolve, onStatus}

// Is the browser toolchain bundle reachable AND cleared for use? (Served
// same-origin: on the deployed site directly, locally through serve.py's
// caching proxy.) The manifest's runtimeValidated flag is the kill switch:
// artifacts from this pipeline ship to real badges, so the toolchain stays
// dark until its output has passed the QEMU battery — and can be disabled
// server-side without a redeploy if a codegen problem ever surfaces.
export async function probeBrowserToolchain() {
  if (browserProbe && Date.now() - browserProbe.at < ENDPOINT_PROBE_TTL) {
    return browserProbe.available;
  }
  let available = false;
  try {
    const r = await fetch(TOOLCHAIN_URL, { method: "GET" });
    if (r.ok) {
      const manifest = await r.json();
      available = manifest?.runtimeValidated === true;
    }
  } catch {
    available = false;
  }
  browserProbe = { at: Date.now(), available };
  return available;
}

function ensureClangWorker() {
  if (clangWorker) return clangWorker;
  const BUILD_TAG = typeof __BUILD_ID__ === "string" ? __BUILD_ID__ : "dev";
  clangWorker = new Worker(
    new URL(`./clang-worker.js?b=${BUILD_TAG}`, import.meta.url),
    { type: "module" }
  );
  clangWorker.onmessage = (ev) => {
    const msg = ev.data;
    const pending = pendingCompiles.get(msg.id);
    if (!pending) return;
    if (msg.type === "progress") pending.onStatus(msg.note);
    else if (msg.type === "result") {
      pendingCompiles.delete(msg.id);
      pending.resolve(msg.response);
    }
  };
  clangWorker.onerror = () => {
    // Fail every in-flight compile; the worker respawns on the next build.
    for (const [id, pending] of pendingCompiles) {
      pendingCompiles.delete(id);
      pending.resolve({
        success: false, artifacts: {}, diagnostics: [],
        rawOutput: "", error: "the compiler worker crashed",
      });
    }
    clangWorker?.terminate();
    clangWorker = null;
  };
  return clangWorker;
}

function scheduleClangWorkerTeardown() {
  clearTimeout(clangWorkerIdleTimer);
  // The booted toolchain holds ~200 MB of memory; drop it after idling.
  // The browser HTTP cache makes the next boot cheap.
  clangWorkerIdleTimer = setTimeout(() => {
    if (pendingCompiles.size === 0 && clangWorker) {
      clangWorker.terminate();
      clangWorker = null;
    }
  }, 5 * 60000);
}

// First build includes the one-time toolchain download; later ones are pure
// compute. Either way a compile that exceeds the budget kills the worker —
// hostile input (macro bombs, include cycles clang's limits miss) must not
// wedge a tab forever.
const BROWSER_COMPILE_TIMEOUT_MS = 180000;

function compileInBrowser(request, onStatus) {
  return new Promise((resolve) => {
    const id = ++compileSeq;
    const timer = setTimeout(() => {
      if (!pendingCompiles.delete(id)) return;
      clangWorker?.terminate();
      clangWorker = null;
      resolve({
        success: false,
        artifacts: {},
        diagnostics: [{
          file: null, line: null, column: null, severity: "error",
          message: "native build timed out after 3 minutes and was stopped",
        }],
        rawOutput: "",
      });
    }, BROWSER_COMPILE_TIMEOUT_MS);
    pendingCompiles.set(id, {
      onStatus,
      resolve: (response) => {
        clearTimeout(timer);
        scheduleClangWorkerTeardown();
        resolve(response);
      },
    });
    ensureClangWorker().postMessage({
      type: "compile",
      id,
      modules: request.modules,
    });
  });
}

let endpointProbe = null; // {at, result}
const ENDPOINT_PROBE_TTL = 60000;

// Is a compile endpoint reachable? (serve.py locally; absent on the CDN.)
export async function probeEndpoint() {
  if (endpointProbe && Date.now() - endpointProbe.at < ENDPOINT_PROBE_TTL) {
    return endpointProbe.result;
  }
  let result = null;
  try {
    const r = await fetch(new URL("native-build/status", document.baseURI));
    if (r.ok) {
      const body = await r.json();
      if (body && body.available) result = body;
    }
  } catch {
    result = null;
  }
  endpointProbe = { at: Date.now(), result };
  return result;
}

async function compileViaEndpoint(request) {
  const r = await fetch(new URL("native-build/compile", document.baseURI), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(request),
  });
  if (!r.ok && r.status !== 200) {
    // The endpoint answers 200 even for compile failures; anything else is
    // infrastructure trouble.
    throw new Error(`compile endpoint returned HTTP ${r.status}`);
  }
  return await r.json();
}

// --- the build entry point ---------------------------------------------------------

export const b64ToBytes = (b64) =>
  Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

// Sanity-check a response's artifacts: names match the request's modules and
// payloads carry the exact .mpy header the badge firmware accepts
// (M, version 6, sub-version 3, arch 10 = xtensawin).
export function validArtifacts(request, artifacts) {
  const expected = new Set(request.modules.map((m) => `${m.name}.mpy`));
  const names = Object.keys(artifacts || {});
  if (names.length !== expected.size) return false;
  for (const name of names) {
    if (!expected.has(name)) return false;
    let bytes;
    try {
      bytes = b64ToBytes(artifacts[name]);
    } catch {
      return false;
    }
    if (bytes.length < 4 || bytes.length > 256 * 1024) return false;
    if (bytes[0] !== 0x4d || bytes[1] !== 6 || bytes[2] !== ((10 << 2) | 3)) {
      return false;
    }
  }
  return true;
}

// Build (or fetch) the artifacts for a project's C modules.
// Returns {status: "built", key, artifacts, toolchain, source} on success,
// {status: "failed", diagnostics, rawOutput} on a compile error,
// {status: "unavailable", reason} when no provider can compile here,
// {status: "unbuilt", key} when allowEndpoint:false found nothing cached,
// or null for projects without C modules.
export async function buildProject(
  files,
  { onStatus = () => {}, force = false, allowEndpoint = true } = {}
) {
  const request = buildRequest(files);
  if (!request) return null;
  const key = await artifactKey(files);

  if (!force) {
    const cached = getCachedBuild(key);
    if (cached && validArtifacts(request, cached.artifacts)) {
      return { status: "built", key, artifacts: cached.artifacts, toolchain: cached.toolchain, source: "cache" };
    }
    onStatus("checking prebuilt artifacts…");
    const prebuilt = await fetchPrebuilt(key);
    if (prebuilt && validArtifacts(request, prebuilt.artifacts)) {
      storeCachedBuild(key, prebuilt);
      return { status: "built", key, artifacts: prebuilt.artifacts, toolchain: prebuilt.toolchain, source: "prebuilt" };
    }
  }

  if (!allowEndpoint) return { status: "unbuilt", key };

  onStatus("looking for a compiler…");

  // Preferred: compile entirely in this browser (clang.wasm + MicroPython's
  // linker under Pyodide) — works offline, on the static site, everywhere.
  if (await probeBrowserToolchain()) {
    const response = await compileInBrowser(request, onStatus);
    if (response && response.success && validArtifacts(request, response.artifacts)) {
      storeCachedBuild(key, response);
      return { status: "built", key, artifacts: response.artifacts, toolchain: response.toolchain, source: "browser" };
    }
    // A structured compile failure is authoritative — the user's code is
    // wrong, and the endpoint would say the same thing.
    if (response && (response.diagnostics?.length || !response.error)) {
      return {
        status: "failed",
        key,
        diagnostics: Array.isArray(response?.diagnostics) ? response.diagnostics : [],
        rawOutput: typeof response?.rawOutput === "string" ? response.rawOutput : "",
      };
    }
    // Infrastructure trouble (toolchain fetch/boot failed): fall through to
    // the compile endpoint if one exists — but say why, or the fallback
    // silently masks a broken browser toolchain.
    console.warn(
      "in-browser compile unavailable:",
      response?.error,
      "\n",
      response?.rawOutput || ""
    );
  }

  const endpoint = await probeEndpoint();
  if (!endpoint) {
    return {
      status: "unavailable",
      key,
      reason:
        "No native compiler is reachable from this page yet. Run the editor " +
        "locally (web/serve.py + docker) to compile C modules, or retry once " +
        "the in-browser compiler finishes downloading.",
    };
  }
  onStatus("compiling for ESP32-S3 (build service)…");
  let response;
  try {
    response = await compileViaEndpoint(request);
  } catch (err) {
    return { status: "unavailable", key, reason: String(err?.message || err) };
  }
  if (response && response.success && validArtifacts(request, response.artifacts)) {
    storeCachedBuild(key, response);
    return { status: "built", key, artifacts: response.artifacts, toolchain: response.toolchain, source: "endpoint" };
  }
  return {
    status: "failed",
    key,
    diagnostics: Array.isArray(response?.diagnostics) ? response.diagnostics : [],
    rawOutput: typeof response?.rawOutput === "string" ? response.rawOutput : "",
  };
}

// The artifact list in the shape the badge write / flash paths consume.
export function artifactFiles(artifacts) {
  return Object.entries(artifacts).map(([fname, b64]) => ({
    fname,
    path: fname,
    payload: b64ToBytes(b64),
    bytes: b64ToBytes(b64),
  }));
}
