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

const PREVIEW_BASE = "/toolchains/mpy-preview-v1/";
const CLANG_BASE = "/toolchains/clang-xtensa-v1/";
export const PREVIEW_TOOLCHAIN_ID =
  "shim-v1+cpython-3.14.2+emscripten-5.0.3+clang-esp-19.1.2";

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
    if (file.endsWith(`${mod}.user.c`) || file.endsWith(`${mod}.c`)) file = `native/${mod}.c`;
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

function fill(tmpl, vars) {
  return tmpl.map((a) => a.replace(/\{(\w+)\}/g, (_, k) => (k in vars ? vars[k] : `{${k}}`)));
}

function mountSysroot(fs, sysroot) {
  for (const [path, bytes] of sysroot) {
    const full = "/sysroot/" + path;
    const dir = full.slice(0, full.lastIndexOf("/"));
    fs.mkdirTree(dir);
    fs.writeFile(full, bytes);
  }
}

// --- compile one module -----------------------------------------------------------

async function compileModule(boot, mod, sources) {
  const { createClang, createLd, clangWasm, ldWasm, sysroot, cc1, ld } = boot;
  const userC = sources[`native/${mod}.c`];
  if (userC == null) throw new Error(`missing native/${mod}.c`);

  const qstrH = qstrHeader(userC);
  const glue = glueSource(mod);
  const shimRuntime = sysroot.get("shim/mpshim_runtime.c");
  const headers = {};
  for (const [path, text] of Object.entries(sources)) {
    const h = /^native\/([^/]+\.h)$/.exec(path);
    if (h) headers[h[1]] = text;
  }

  let stderr = "";
  // clang.wasm tears down LLVM's option registry after each callMain, so
  // reusing an instance rejects the -mllvm flags on the 2nd run. One fresh
  // instance per translation unit (its documented usage). The sysroot is
  // small (~70 headers); mounting it per TU is cheap next to the compile.
  async function compileTU(input, out, qstr, workFiles) {
    const clang = await createClang({
      wasmBinary: clangWasm,
      noInitialRun: true,
      print: (s) => (stderr += s + "\n"),
      printErr: (s) => (stderr += s + "\n"),
      locateFile: (f) => CLANG_BASE + f,
    });
    mountSysroot(clang.FS, sysroot);
    clang.FS.mkdirTree("/work");
    for (const [name, bytes] of Object.entries(workFiles)) {
      clang.FS.writeFile(`/work/${name}`, bytes);
    }
    clang.FS.chdir("/work");
    let rc;
    try {
      rc = clang.callMain(fill(cc1, { IN: input, OUT: out, QSTR: qstr }));
    } catch (err) {
      rc = -1;
      stderr += `\nclang crashed: ${err?.message || err}`;
    }
    return rc === 0 ? clang.FS.readFile(`/work/${out}`) : null;
  }

  // The unchanged user module (force-including its qstr header + any sibling
  // native/*.h), the shim runtime, and the generated PyInit glue.
  const userObj = await compileTU(`${mod}.user.c`, `${mod}.o`, `${mod}.qstr.h`, {
    [`${mod}.user.c`]: userC,
    [`${mod}.qstr.h`]: qstrH,
    ...headers,
  });
  if (!userObj) return { ok: false, raw: scrub(stderr), diagnostics: parseDiagnostics(stderr, mod) };

  const shimObj = await compileTU("mpshim_runtime.c", "mpshim_runtime.o", "empty.qstr.h", {
    "mpshim_runtime.c": shimRuntime,
    "empty.qstr.h": "",
  });
  if (!shimObj) return { ok: false, raw: scrub(stderr), diagnostics: parseDiagnostics(stderr, mod) };

  const glueObj = await compileTU(`${mod}.glue.c`, `${mod}.glue.o`, "empty.qstr.h", {
    [`${mod}.glue.c`]: glue,
    "empty.qstr.h": "",
  });
  if (!glueObj) return { ok: false, raw: scrub(stderr), diagnostics: parseDiagnostics(stderr, mod) };

  const objs = [
    [`${mod}.o`, userObj],
    ["mpshim_runtime.o", shimObj],
    [`${mod}.glue.o`, glueObj],
  ];

  const linker = await createLd({
    wasmBinary: ldWasm,
    noInitialRun: true,
    thisProgram: "wasm-ld",
    print: (s) => (stderr += s + "\n"),
    printErr: (s) => (stderr += s + "\n"),
    locateFile: (f) => PREVIEW_BASE + f,
  });
  linker.FS.mkdirTree("/work");
  for (const [name, bytes] of objs) linker.FS.writeFile(`/work/${name}`, bytes);
  linker.FS.chdir("/work");
  const soName = `${mod}.so`;
  // ld template ends with {OUT}; append the object basenames after it.
  const ldArgv = [...fill(ld, { OUT: soName }), ...objs.map(([n]) => n)];
  let rc;
  try {
    rc = linker.callMain(ldArgv);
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
  const so = linker.FS.readFile(`/work/${soName}`);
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
