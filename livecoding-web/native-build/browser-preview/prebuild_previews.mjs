// prebuild_previews.mjs — compile the demo projects' C modules to preview
// side modules at SITE-BUILD time, so opening a C demo runs instantly with
// no ~15 MB toolchain download.
//
// It runs the EXACT browser preview pipeline (clang.wasm + wasm-ld.wasm from
// the mpy-preview-v1 bundle) under Node, via the same shared core the Worker
// uses (web/src/preview-compile-core.js), and writes each artifact to
//   dist/previews/<key>.json  = { so: <base64>, toolchain }
// under the same content-address key the client computes
// (web/src/preview-build.js previewModuleKeys), so the client's fetchPrebuilt
// finds it. build.js's badge prebuild is the analogue for Xtensa .mpy.
//
// Usage: node prebuild_previews.mjs <demos-root> <dist-dir>
//   demos-root = livecoding-web (dirs like fastcode/ with native/*.c)
//   dist-dir   = the built site (writes dist/previews/)
//
// Offline/failure-tolerant: if the toolchain can't be fetched, it warns and
// exits 0 (the demo then falls back to the in-browser compile at runtime).

import { readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, existsSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_SRC = join(HERE, "..", "..", "web", "src");
const CACHE = join(HERE, "..", "..", "web", ".cache", "preview-toolchain");

const [demosRoot, distDir] = process.argv.slice(2);
if (!demosRoot || !distDir) {
  console.error("usage: node prebuild_previews.mjs <demos-root> <dist-dir>");
  process.exit(2);
}

const BASE = process.env.TOOLCHAIN_BASE || "https://protogon.codemyriad.io/toolchains";
const PREVIEW = `${BASE}/mpy-preview-v1`;
const CLANG = `${BASE}/clang-xtensa-v1`;

// --- fetch + cache the immutable toolchain bundle -------------------------------

async function cached(url, name) {
  const path = join(CACHE, name);
  if (existsSync(path)) return new Uint8Array(readFileSync(path));
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} fetching ${url}`);
  const bytes = new Uint8Array(await r.arrayBuffer());
  mkdirSync(CACHE, { recursive: true });
  writeFileSync(path, bytes);
  return bytes;
}

// ustar reader (mirrors preview-worker.js untar).
function untar(buf) {
  const files = new Map();
  const td = new TextDecoder();
  let off = 0;
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    let name = td.decode(header.subarray(0, 100)).replace(/\0.*$/, "");
    const prefix = td.decode(header.subarray(345, 500)).replace(/\0.*$/, "");
    if (prefix) name = prefix + "/" + name;
    const size = parseInt(td.decode(header.subarray(124, 136)).replace(/[^0-7]/g, "") || "0", 8);
    const type = String.fromCharCode(header[156]);
    off += 512;
    if (type === "0" || type === "\0") files.set(name.replace(/^\.\//, ""), buf.subarray(off, off + size));
    off += Math.ceil(size / 512) * 512;
  }
  return files;
}

async function bootToolchain() {
  const [clangGz, ldGz, sysrootGz, argsBytes, clangMjs, ldMjs] = await Promise.all([
    cached(`${CLANG}/clang.wasm.gz`, "clang.wasm.gz"),
    cached(`${PREVIEW}/wasm-ld.wasm.gz`, "wasm-ld.wasm.gz"),
    cached(`${PREVIEW}/preview-sysroot.tar.gz`, "preview-sysroot.tar.gz"),
    cached(`${PREVIEW}/cc1-args-wasm.json`, "cc1-args-wasm.json"),
    cached(`${CLANG}/clang.mjs`, "clang.mjs"),
    cached(`${PREVIEW}/wasm-ld.mjs`, "wasm-ld.mjs"),
  ]);
  const createClang = (await import(pathToFileURL(join(CACHE, "clang.mjs")).href)).default;
  const createLd = (await import(pathToFileURL(join(CACHE, "wasm-ld.mjs")).href)).default;
  const args = JSON.parse(new TextDecoder().decode(argsBytes));
  return {
    createClang,
    createLd,
    clangWasm: gunzipSync(clangGz),
    ldWasm: gunzipSync(ldGz),
    sysroot: untar(gunzipSync(sysrootGz)),
    cc1: args.cc1,
    ld: args.ld,
    // Node: wasmBinary is provided, so no auxiliary files are fetched.
    locateClang: (f) => f,
    locatePreview: (f) => f,
  };
}

// --- collect the demo projects' files (matching what the client loads) --------

function readProject(demoDir) {
  // Same shape as parseBundle(demos/<id>.json): app.py + native/*.c|*.h + *.py.
  const files = {};
  const appPy = join(demoDir, "app.py");
  if (existsSync(appPy)) files["app.py"] = readFileSync(appPy, "utf8");
  for (const name of readdirSync(demoDir)) {
    if (name.endsWith(".py") && name !== "app.py") files[name] = readFileSync(join(demoDir, name), "utf8");
  }
  const nativeDir = join(demoDir, "native");
  if (existsSync(nativeDir)) {
    for (const name of readdirSync(nativeDir)) {
      if (name.endsWith(".c") || name.endsWith(".h")) {
        files[`native/${name}`] = readFileSync(join(nativeDir, name), "utf8");
      }
    }
  }
  return files;
}

function demoDirsWithC(root) {
  const out = [];
  for (const name of readdirSync(root)) {
    const dir = join(root, name);
    if (!statSync(dir).isDirectory()) continue;
    const nativeDir = join(dir, "native");
    if (existsSync(nativeDir) && readdirSync(nativeDir).some((f) => f.endsWith(".c"))) {
      out.push({ id: name, dir });
    }
  }
  return out;
}

// --- main -----------------------------------------------------------------------

const b64 = (bytes) => Buffer.from(bytes).toString("base64");

const demos = demoDirsWithC(demosRoot);
if (!demos.length) {
  console.log("   no demos with native/*.c — nothing to prebuild");
  process.exit(0);
}

let core, previewModuleKeys;
try {
  core = await import(pathToFileURL(join(WEB_SRC, "preview-compile-core.js")).href);
  ({ previewModuleKeys } = await import(pathToFileURL(join(WEB_SRC, "preview-build.js")).href));
} catch (err) {
  console.error(`   ERROR loading preview core: ${err?.message || err}`);
  process.exit(1);
}

let toolchain;
try {
  toolchain = await bootToolchain();
} catch (err) {
  console.warn(`   WARNING: preview toolchain unavailable (${err?.message || err});`);
  console.warn("   demos will compile in-browser at runtime instead. Skipping prebuild.");
  process.exit(0);
}

const outDir = join(distDir, "previews");
mkdirSync(outDir, { recursive: true });
let count = 0;
const mapping = {};
for (const { id, dir } of demos) {
  const files = readProject(dir);
  const keyed = await previewModuleKeys(files);
  for (const { mod, key } of keyed) {
    const result = await core.compileModule(toolchain, mod.name, mod.sources);
    if (!result.ok) {
      console.error(`   ERROR: ${id}/${mod.name} failed to compile for preview:`);
      console.error(result.raw);
      process.exit(1);
    }
    writeFileSync(
      join(outDir, `${key}.json`),
      JSON.stringify({ so: b64(result.so), toolchain: core.PREVIEW_TOOLCHAIN_ID })
    );
    mapping[`${id}/${mod.name}`] = key;
    count++;
  }
}
console.log(`   ${count} preview module(s) prebuilt:`);
for (const [k, v] of Object.entries(mapping)) console.log(`     ${k} -> ${v.slice(0, 16)}…`);
