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
// The toolchain bundle (~55 MB, immutable, browser-cached) is fetched once
// from /toolchains/mpy-preview-v1/. Contract with that bundle:
//   MANIFEST.json     {files, runtimeValidated, ...}
//   clang.mjs         + clang.wasm.gz
//   wasm-ld.mjs       + wasm-ld.wasm.gz
//   preview-sysroot.tar.gz   shim/ (py/dynruntime.h + mpshim_runtime.c +
//                            mpshim headers), pyinc/ (CPython 3.14 wasm
//                            headers), eminc/ (emscripten wasm32 sysroot),
//                            clang builtins if not in the clang bundle
//   cc1-args-wasm.json  {cc1: [...tmpl], ld: [...tmpl], sources: [...],
//                        includeDirs: [...]}  with {IN}/{OUT}/{QSTR}/{MOD}
//
// Protocol: {type:"compile", id, modules:[{name, sources:{path:text}}]}
//   -> {type:"progress", id, note}
//   -> {type:"result", id, response}  (same shape as build.js/native-build)

const BASE = "/toolchains/mpy-preview-v1/";
export const PREVIEW_TOOLCHAIN_ID =
  "shim-v1+cpython-3.14.2+emscripten-5.0.3+clang-esp-19.1.2";

const post = (msg) => self.postMessage(msg);

// --- tiny gzip + tar (no deps; a side module has no Pyodide to unpack for) ---

async function gunzip(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(s).arrayBuffer());
}

// ustar reader -> Map(path -> Uint8Array). Enough for our own tarballs.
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
    const size = parseInt(td.decode(header.subarray(124, 136)).replace(/\0.*$/, "").trim() || "0", 8);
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

async function fetchBytes(rel, note, id) {
  post({ type: "progress", id, note });
  const r = await fetch(BASE + rel);
  if (!r.ok) throw new Error(`${r.status} fetching ${BASE}${rel}`);
  return new Uint8Array(await r.arrayBuffer());
}

async function ensureBoot(id) {
  if (bootPromise) return bootPromise;
  bootPromise = (async () => {
    const clangUrl = new URL(BASE + "clang.mjs", self.location.origin).href;
    const ldUrl = new URL(BASE + "wasm-ld.mjs", self.location.origin).href;
    const [clangMod, clangGz, ldMod, ldGz, sysrootGz, argsBytes] = await Promise.all([
      import(clangUrl),
      fetchBytes("clang.wasm.gz", "downloading the C compiler (one-time)…", id),
      import(ldUrl),
      fetchBytes("wasm-ld.wasm.gz", "downloading the linker…", id),
      fetchBytes("preview-sysroot.tar.gz", "fetching headers + shim…", id),
      fetchBytes("cc1-args-wasm.json", "fetching build config…", id),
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
      sysroot, // Map(path -> bytes)
      args,
    };
  })().catch((err) => {
    bootPromise = null;
    throw err;
  });
  return bootPromise;
}

// --- per-module generation (mirrors the shim spike's build.sh) -----------------

// A qstr in the shim is just its string form. Scan the user's C for MP_QSTR_*
// and emit the defines (force-included when compiling the module).
function qstrHeader(cSource) {
  const names = new Set();
  const re = /MP_QSTR_([A-Za-z0-9_]+)/g;
  let m;
  while ((m = re.exec(cSource))) names.add(m[1]);
  let out = "/* auto-generated qstr defines */\n";
  for (const n of [...names].sort()) out += `#define MP_QSTR_${n} "${n}"\n`;
  return out;
}

function glueSource(mod) {
  return `#define PY_SSIZE_T_CLEAN
#include <Python.h>
#include "py/dynruntime.h"
extern mp_obj_t mpy_init(mp_obj_fun_bc_t *, size_t, size_t, mp_obj_t *);
PyObject *mpshim_init_module(struct PyModuleDef *, mpshim_initfn_t);
static struct PyModuleDef moddef = { PyModuleDef_HEAD_INIT, "${mod}", NULL, -1, NULL, NULL, NULL, NULL, NULL };
PyMODINIT_FUNC PyInit_${mod}(void) {
    return mpshim_init_module(&moddef, (mpshim_initfn_t)mpy_init);
}
`;
}

// clang diagnostics -> structured, mapped back to native/<mod>.c.
function parseDiagnostics(raw, mod) {
  const out = [];
  const re = /^([^\s:]+):(\d+):(\d+):\s+(error|warning|fatal error):\s+(.*)$/gm;
  let m;
  while ((m = re.exec(raw))) {
    let [, file, line, column, severity, message] = m;
    if (file.endsWith(`${mod}.c`) || file.endsWith(`${mod}.user.c`)) file = `native/${mod}.c`;
    else if (/^[A-Za-z0-9_]+\.h$/.test(file)) file = `native/${file}`;
    else if (!file.startsWith("native/")) file = null;
    out.push({
      file,
      line: file ? Number(line) : null,
      column: file ? Number(column) : null,
      severity: severity === "warning" ? "warning" : "error",
      message,
    });
  }
  return out;
}

const scrub = (t) => t.replaceAll("/work/", "").replaceAll("/sysroot/", "");
const b64 = (bytes) => {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
};

// --- compile one module -----------------------------------------------------------

function mountSysroot(fs, sysroot) {
  for (const [path, bytes] of sysroot) {
    const full = "/sysroot/" + path;
    const dir = full.slice(0, full.lastIndexOf("/"));
    fs.mkdirTree(dir);
    fs.writeFile(full, bytes);
  }
}

function fillArgs(tmpl, vars) {
  return tmpl.map((a) =>
    a.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? vars[k] : `{${k}}`))
  );
}

async function compileModule(boot, mod, sources) {
  const { createClang, createLd, clangWasm, ldWasm, sysroot, args } = boot;
  const cName = `native/${mod}.c`;
  const userC = sources[cName];
  if (userC == null) throw new Error(`missing ${cName}`);

  let stderr = "";
  const clang = await createClang({
    wasmBinary: clangWasm,
    noInitialRun: true,
    print: (s) => (stderr += s + "\n"),
    printErr: (s) => (stderr += s + "\n"),
    locateFile: (f) => BASE + f,
  });
  mountSysroot(clang.FS, sysroot);
  clang.FS.mkdirTree("/work");
  // The user module, plus its headers, the shim runtime, the generated glue.
  clang.FS.writeFile(`/work/${mod}.user.c`, userC);
  for (const [path, text] of Object.entries(sources)) {
    const m = /^native\/([^/]+\.h)$/.exec(path);
    if (m) {
      clang.FS.writeFile(`/work/${m[1]}`, text);
    }
  }
  clang.FS.writeFile(`/work/${mod}.qstr.h`, qstrHeader(userC));
  clang.FS.writeFile(`/work/${mod}.glue.c`, glueSource(mod));
  clang.FS.chdir("/work");

  // Compile each TU. The shim runtime + glue use fixed flags; the user module
  // additionally force-includes its qstr header.
  const objects = [];
  const compile = (input, out, extra = []) => {
    const argv = [
      ...fillArgs(args.cc1, { IN: input, OUT: out, QSTR: `${mod}.qstr.h`, MOD: mod }),
      ...extra,
    ];
    let rc;
    try {
      rc = clang.callMain(argv);
    } catch (err) {
      rc = -1;
      stderr += `\nclang crashed: ${err?.message || err}`;
    }
    return rc;
  };

  if (compile(`${mod}.user.c`, `${mod}.o`, ["-include", `${mod}.qstr.h`]) !== 0) {
    return { ok: false, raw: scrub(stderr), diagnostics: parseDiagnostics(stderr, mod) };
  }
  objects.push(`/work/${mod}.o`);
  // The shim runtime is identical for every module; compile it too (small).
  clang.FS.writeFile("/work/mpshim_runtime.c", new TextDecoder().decode(sysroot.get("shim/mpshim_runtime.c")));
  if (compile("mpshim_runtime.c", "mpshim_runtime.o") !== 0) {
    return { ok: false, raw: scrub(stderr), diagnostics: parseDiagnostics(stderr, mod) };
  }
  objects.push("/work/mpshim_runtime.o");
  if (compile(`${mod}.glue.c`, `${mod}.glue.o`) !== 0) {
    return { ok: false, raw: scrub(stderr), diagnostics: parseDiagnostics(stderr, mod) };
  }
  objects.push(`/work/${mod}.glue.o`);

  // Read objects out, hand them to wasm-ld.
  const objBytes = objects.map((p) => clang.FS.readFile(p));

  const ld = await createLd({
    wasmBinary: ldWasm,
    noInitialRun: true,
    print: (s) => (stderr += s + "\n"),
    printErr: (s) => (stderr += s + "\n"),
    locateFile: (f) => BASE + f,
  });
  ld.FS.mkdirTree("/work");
  objects.forEach((p, i) => ld.FS.writeFile(`/work/${p.split("/").pop()}`, objBytes[i]));
  const soName = `${mod}.so`;
  const ldArgv = fillArgs(args.ld, {
    OUT: soName,
    OBJS: "", // objects appended below
    MOD: mod,
  }).filter((a) => a !== "");
  const fullLd = [...ldArgv, ...objects.map((p) => p.split("/").pop())];
  ld.FS.chdir("/work");
  let rc;
  try {
    rc = ld.callMain(fullLd);
  } catch (err) {
    rc = -1;
    stderr += `\nwasm-ld crashed: ${err?.message || err}`;
  }
  if (rc !== 0) {
    return {
      ok: false,
      raw: scrub(stderr),
      diagnostics: [{ file: null, line: null, column: null, severity: "error", message: scrub(stderr).trim().split("\n").pop() || "link failed" }],
    };
  }
  const so = ld.FS.readFile(`/work/${soName}`);
  return { ok: true, raw: scrub(stderr), so };
}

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
