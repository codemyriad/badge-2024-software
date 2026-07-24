// preview-worker.js — the in-browser preview compiler.
//
// Turns a user's UNCHANGED native/<mod>.c (written against MicroPython's
// py/dynruntime.h) into a WebAssembly CPython extension the simulator's
// Pyodide can import, so the live preview runs the real C. Pipeline:
//
//   clang.wasm (wasm32)  compiles the .c + the dynruntime→CPython shim
//                        runtime + a generated PyInit glue to objects
//   wasm-ld.wasm         links them into a Pyodide side module (.so)
//
// No emscripten driver, no Pyodide here — a side module is a plain wasm
// shared library; the link imports CPython symbols dynamically (resolved by
// the sim's Pyodide at load) and exports only PyInit_<mod>.
//
// Toolchain: clang is reused from the badge bundle (clang-xtensa-v1) to avoid
// a second ~14 MB download; wasm-ld + sysroot + the frozen arg vectors come
// from mpy-preview-v1. Both immutable and browser-cached. The arg vectors and
// sysroot layout are the authoritative contract (cc1-args-wasm.json).

import { compileModule, PREVIEW_TOOLCHAIN_ID } from "./preview-compile-core.js";

const PREVIEW_BASE = "/toolchains/mpy-preview-v1/";
const CLANG_BASE = "/toolchains/clang-xtensa-v1/";

const post = (msg) => self.postMessage(msg);

// --- tiny gzip + tar (no deps; a side module has no Pyodide to unpack for) ---

async function gunzip(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

// ustar reader -> Map(path -> Uint8Array), stripping any leading "./".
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
    if (type === "0" || type === "\0") {
      files.set(name.replace(/^\.\//, ""), buf.subarray(off, off + size));
    }
    off += Math.ceil(size / 512) * 512;
  }
  return files;
}

// --- one-time boot ------------------------------------------------------------

let bootPromise = null;

async function fetchBytes(url, note, id) {
  post({ type: "progress", id, note });
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} fetching ${url}`);
  return new Uint8Array(await r.arrayBuffer());
}

async function ensureBoot(id) {
  if (bootPromise) return bootPromise;
  bootPromise = (async () => {
    const clangUrl = new URL(CLANG_BASE + "clang.mjs", self.location.origin).href;
    const ldUrl = new URL(PREVIEW_BASE + "wasm-ld.mjs", self.location.origin).href;
    const [clangMod, clangGz, ldMod, ldGz, sysrootGz, argsBytes] = await Promise.all([
      import(clangUrl),
      fetchBytes(CLANG_BASE + "clang.wasm.gz", "downloading the C compiler (one-time)…", id),
      import(ldUrl),
      fetchBytes(PREVIEW_BASE + "wasm-ld.wasm.gz", "downloading the linker…", id),
      fetchBytes(PREVIEW_BASE + "preview-sysroot.tar.gz", "fetching headers + shim…", id),
      fetchBytes(PREVIEW_BASE + "cc1-args-wasm.json", "fetching build config…", id),
    ]);
    post({ type: "progress", id, note: "unpacking the compiler…" });
    const [clangWasm, ldWasm, sysroot] = await Promise.all([
      gunzip(clangGz),
      gunzip(ldGz),
      gunzip(sysrootGz).then(untar),
    ]);
    const args = JSON.parse(new TextDecoder().decode(argsBytes));
    return {
      createClang: clangMod.default,
      createLd: ldMod.default,
      clangWasm,
      ldWasm,
      sysroot,
      cc1: args.cc1, // flat template, placeholders {IN}/{OUT}/{QSTR}
      ld: args.ld, // flat template, ends with {OUT}; objects appended after
      locateClang: (f) => CLANG_BASE + f,
      locatePreview: (f) => PREVIEW_BASE + f,
    };
  })().catch((err) => {
    bootPromise = null;
    throw err;
  });
  return bootPromise;
}

// Compile+link runs in the shared core (preview-compile-core.js). The worker
// only bases64-encodes the resulting side module for the page.
const b64 = (bytes) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

async function handleCompile(msg) {
  const { id, modules } = msg;
  let response;
  try {
    const boot = await ensureBoot(id);
    const artifacts = {};
    const diagnostics = [];
    let raw = "";
    let success = true;
    for (const m of modules) {
      post({ type: "progress", id, note: `compiling native/${m.name}.c for the preview…` });
      const r = await compileModule(boot, m.name, m.sources);
      raw += (raw ? "\n" : "") + `=== ${m.name} ===\n` + r.raw;
      diagnostics.push(...(r.diagnostics || []));
      if (!r.ok) {
        success = false;
        break;
      }
      artifacts[m.name] = b64(r.so);
    }
    response = {
      success,
      artifacts: success ? artifacts : {},
      diagnostics,
      rawOutput: raw,
      toolchain: { id: PREVIEW_TOOLCHAIN_ID },
    };
  } catch (err) {
    response = { success: false, artifacts: {}, diagnostics: [], rawOutput: String(err?.stack || err), error: String(err?.message || err) };
  }
  post({ type: "result", id, response });
}

self.onmessage = (ev) => {
  if (ev.data?.type === "compile") void handleCompile(ev.data);
};
