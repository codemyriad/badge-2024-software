// preview-compile-core.js — the environment-agnostic heart of the preview
// compiler: given a booted toolchain (clang.wasm + wasm-ld.wasm factories +
// the sysroot + the frozen arg vectors), turn a user's UNCHANGED
// native/<mod>.c into a Pyodide-loadable WebAssembly CPython extension.
//
// Both callers share this so their output can't drift:
//   - src/preview-worker.js  (browser Worker; boots via fetch)
//   - native-build/browser-preview/prebuild_previews.mjs  (Node; boots via fs)
//
// A `toolchain` here is:
//   { createClang, createLd,      Emscripten module factories (clang / wasm-ld)
//     clangWasm, ldWasm,          their .wasm bytes (Uint8Array)
//     sysroot,                    Map(path -> bytes): clang-resource/,
//                                 emscripten-sysroot/, pyinc/, shim/
//     cc1, ld,                    frozen arg templates ({IN}/{OUT}/{QSTR})
//     locateClang?, locatePreview? optional locateFile helpers (default id) }

export const PREVIEW_TOOLCHAIN_ID =
  "shim-v1+cpython-3.14.2+emscripten-5.0.3+clang-esp-19.1.2";

// A qstr in the shim is just its string form. Scan the user's C for MP_QSTR_*
// and emit the defines (force-included when compiling the module).
export function qstrHeader(cSource) {
  const names = new Set();
  const re = /MP_QSTR_([A-Za-z0-9_]+)/g;
  let m;
  while ((m = re.exec(cSource))) names.add(m[1]);
  let out = "/* auto-generated qstr defines */\n";
  for (const n of [...names].sort()) out += `#define MP_QSTR_${n} "${n}"\n`;
  return out;
}

// The generated CPython entry point that calls the natmod's mpy_init.
export function glueSource(mod) {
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
export function parseDiagnostics(raw, mod) {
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

// Compile+link one module. sources = {"native/<mod>.c": text, "native/*.h": …}.
// Returns { ok:true, raw, so } or { ok:false, raw, diagnostics }.
export async function compileModule(toolchain, mod, sources) {
  const { createClang, createLd, clangWasm, ldWasm, sysroot, cc1, ld } = toolchain;
  const locateClang = toolchain.locateClang || ((f) => f);
  const locatePreview = toolchain.locatePreview || ((f) => f);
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
      locateFile: locateClang,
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
    locateFile: locatePreview,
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
