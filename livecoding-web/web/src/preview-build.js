// preview-build.js — compiling a project's native/<mod>.c into modules the
// SIMULATOR can run, so the live preview executes the user's REAL C code
// (no Python twin). Pure logic + fetch; no DOM.
//
// A C module is compiled to a WebAssembly CPython extension (.so) against a
// shim that reimplements MicroPython's py/dynruntime.h on the CPython C API
// (Pyodide is CPython). On wasm32 mp_int_t is 32-bit — same as the badge —
// so integer overflow and the whole dynruntime surface behave identically;
// the module cannot observe that it isn't on hardware.
//
// This is the PREVIEW counterpart of build.js (which makes Xtensa .mpy for
// the badge). Both content-address by source, with separate toolchain pins.
//
// Providers, in order:
//   1. in-memory cache    per-tab, keyed by content hash
//   2. prebuilt static    previews/<key>.json shipped with the site (demos)
//   3. browser compiler   preview-worker.js: clang.wasm (wasm32) + wasm-ld.wasm
//                         link a Pyodide side module, entirely client-side

import { cModules } from "./files.js";
// Single source of the toolchain-pin string (bump it there to invalidate
// every preview artifact); re-exported so callers can import it from here.
import { PREVIEW_TOOLCHAIN_ID } from "./preview-compile-core.js";
export { PREVIEW_TOOLCHAIN_ID };

const BUILD = typeof __BUILD_ID__ === "string" ? __BUILD_ID__ : "dev";

// --- request + content address --------------------------------------------------

export function previewRequest(files) {
  const mods = cModules(files);
  if (!mods.length) return null;
  const headers = {};
  for (const name of Object.keys(files)) {
    if (/^native\/[^/]+\.h$/.test(name)) headers[name] = files[name];
  }
  return {
    modules: mods.map(({ name, path }) => ({
      name,
      sources: { [path]: files[path], ...headers },
    })),
  };
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

// Per-module content hash: a module rebuilds only when its own sources change.
async function moduleKey(mod) {
  const text = canonicalJson({ module: mod, toolchain: PREVIEW_TOOLCHAIN_ID });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// A project's C modules paired with their content-address keys. The
// build-time prebuild (native-build/browser-preview/prebuild_previews.mjs)
// imports this so a shipped previews/<key>.json is looked up under the exact
// same key the browser computes here — no drift.
export async function previewModuleKeys(files) {
  const request = previewRequest(files);
  if (!request) return [];
  return Promise.all(
    request.modules.map(async (mod) => ({ mod, key: await moduleKey(mod) }))
  );
}

// --- artifact validity ----------------------------------------------------------

export const b64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

// A valid preview module is a wasm binary (\0asm magic) of sane size.
function validSo(b64) {
  let bytes;
  try {
    bytes = b64ToBytes(b64);
  } catch {
    return false;
  }
  return (
    bytes.length > 8 &&
    bytes.length < 2 * 1024 * 1024 &&
    bytes[0] === 0x00 && bytes[1] === 0x61 && bytes[2] === 0x73 && bytes[3] === 0x6d
  );
}

// --- caches + providers ----------------------------------------------------------

const memCache = new Map(); // moduleKey -> base64 .so

async function fetchPrebuilt(key) {
  try {
    const r = await fetch(new URL(`previews/${key}.json?b=${BUILD}`, document.baseURI));
    if (!r.ok) return null;
    const body = await r.json();
    return body && validSo(body.so) ? body.so : null;
  } catch {
    return null;
  }
}

// --- the preview-compile worker ---------------------------------------------------

const TOOLCHAIN_URL = "/toolchains/mpy-preview-v1/MANIFEST.json";
let toolchainProbe = null; // {at, available}
let worker = null;
let workerIdleTimer = null;
let seq = 0;
const pending = new Map(); // id -> {resolve, onStatus}

export async function probePreviewToolchain() {
  if (toolchainProbe && Date.now() - toolchainProbe.at < 60000) return toolchainProbe.available;
  // ?previewforce=1 accepts the toolchain as soon as it exists, ignoring the
  // runtimeValidated gate — for QA before the flag is flipped. Harmless in
  // production (nobody adds the param).
  const force =
    typeof location !== "undefined" &&
    new URLSearchParams(location.search).has("previewforce");
  let available = false;
  try {
    const r = await fetch(TOOLCHAIN_URL);
    if (r.ok) {
      const m = await r.json();
      available = force || m?.runtimeValidated === true;
    }
  } catch {
    available = false;
  }
  toolchainProbe = { at: Date.now(), available };
  return available;
}

function ensureWorker() {
  if (worker) return worker;
  const tag = typeof __BUILD_ID__ === "string" ? __BUILD_ID__ : "dev";
  worker = new Worker(new URL(`./preview-worker.js?b=${tag}`, import.meta.url), { type: "module" });
  worker.onmessage = (ev) => {
    const msg = ev.data;
    const p = pending.get(msg.id);
    if (!p) return;
    if (msg.type === "progress") p.onStatus(msg.note);
    else if (msg.type === "result") {
      pending.delete(msg.id);
      p.resolve(msg.response);
    }
  };
  worker.onerror = () => {
    for (const [id, p] of pending) {
      pending.delete(id);
      p.resolve({ success: false, error: "the preview compiler crashed" });
    }
    worker?.terminate();
    worker = null;
  };
  return worker;
}

function idleTeardown() {
  clearTimeout(workerIdleTimer);
  workerIdleTimer = setTimeout(() => {
    if (pending.size === 0 && worker) {
      worker.terminate();
      worker = null;
    }
  }, 5 * 60000);
}

const PREVIEW_COMPILE_TIMEOUT_MS = 120000;

function compileInWorker(modules, onStatus) {
  return new Promise((resolve) => {
    const id = ++seq;
    const timer = setTimeout(() => {
      if (!pending.delete(id)) return;
      worker?.terminate();
      worker = null;
      resolve({ success: false, diagnostics: [{ file: null, line: null, severity: "error", message: "preview build timed out" }] });
    }, PREVIEW_COMPILE_TIMEOUT_MS);
    pending.set(id, {
      onStatus,
      resolve: (r) => { clearTimeout(timer); idleTeardown(); resolve(r); },
    });
    ensureWorker().postMessage({ type: "compile", id, modules });
  });
}

// --- the entry point --------------------------------------------------------------

// Build the preview (.so) for every C module of a project.
// Returns { status: "ready", modules: {name: Uint8Array} }
//       | { status: "failed", diagnostics, rawOutput }
//       | { status: "unavailable", reason }
//       | null (no C modules).
export async function buildPreview(files, { onStatus = () => {} } = {}) {
  // Resolve each module independently (cache/prebuilt), collect the misses.
  const keyed = await previewModuleKeys(files);
  if (!keyed.length) return null;
  const modules = {};
  const misses = [];
  for (const { mod, key } of keyed) {
    const cached = memCache.get(key);
    if (cached) {
      modules[mod.name] = b64ToBytes(cached);
      continue;
    }
    misses.push({ mod, key });
  }
  if (misses.length) {
    onStatus("checking prebuilt preview modules…");
    await Promise.all(
      misses.map(async (entry) => {
        const pre = await fetchPrebuilt(entry.key);
        if (pre) {
          memCache.set(entry.key, pre);
          modules[entry.mod.name] = b64ToBytes(pre);
          entry.done = true;
        }
      })
    );
  }
  const toCompile = misses.filter((e) => !e.done);
  if (toCompile.length) {
    if (!(await probePreviewToolchain())) {
      return {
        status: "unavailable",
        reason:
          "The in-browser C compiler isn't available yet on this page. " +
          "Native modules will run in the preview once it's enabled.",
      };
    }
    onStatus("compiling native modules…");
    const response = await compileInWorker(toCompile.map((e) => e.mod), onStatus);
    if (!response || !response.success) {
      return {
        status: "failed",
        diagnostics: Array.isArray(response?.diagnostics) ? response.diagnostics : [],
        rawOutput: typeof response?.rawOutput === "string" ? response.rawOutput : "",
        reason: response?.error,
      };
    }
    for (const entry of toCompile) {
      const b64 = response.artifacts?.[entry.mod.name];
      if (!b64 || !validSo(b64)) {
        return { status: "failed", diagnostics: [{ file: null, line: null, severity: "error", message: `no preview module produced for ${entry.mod.name}` }], rawOutput: "" };
      }
      memCache.set(entry.key, b64);
      modules[entry.mod.name] = b64ToBytes(b64);
    }
  }
  return { status: "ready", modules };
}
