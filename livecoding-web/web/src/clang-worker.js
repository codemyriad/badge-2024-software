// clang-worker.js — the in-browser ESP32-S3 C compiler.
//
// A dedicated Worker that turns a project's native/<mod>.c files into
// badge-loadable <mod>.mpy natmods with NO server anywhere:
//
//   clang.wasm     esp-clang 19.1.2 (Xtensa backend) compiled to WebAssembly
//                  with Emscripten — emits the relocatable ELF object
//   Pyodide       runs MicroPython v1.28.0's own tools: mpy_ld.py --preprocess
//                  (qstr config), postprocess_natmod.py (two clang-vs-gcc
//                  object deltas), mpy_ld.py link + mpy-tool.py merge
//
// The toolchain bundle (~15 MB compressed, immutable, cached by the browser)
// is fetched on first use from /toolchains/<version>/ — same origin both on
// the deployed site and under web/serve.py's local proxy.
//
// Protocol: {type:"compile", id, modules:[{name, sources:{path:text}}]}
//   -> {type:"progress", id, note}
//   -> {type:"result", id, response}   (the native-build JSON contract)

const TOOLCHAIN_VERSION = "clang-xtensa-v1";
const BASE = `/toolchains/${TOOLCHAIN_VERSION}/`;
const CPU = "esp32"; // xtensawin baseline; runs on the S3 (LX7 ⊇ LX6 base ISA)

export const BROWSER_TOOLCHAIN_ID =
  "clang-esp-19.1.2+em5.0.3+xtensawin+mpy-6.3";

const post = (msg) => self.postMessage(msg);

// --- one-time boot -----------------------------------------------------------

let bootPromise = null;
let boot = null; // {pyodide, createClang, wasmBytes, cc1, tcFiles}

async function fetchBytes(rel, note, id) {
  post({ type: "progress", id, note });
  const r = await fetch(BASE + rel);
  if (!r.ok) throw new Error(`${r.status} fetching ${BASE}${rel}`);
  return new Uint8Array(await r.arrayBuffer());
}

async function gunzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(
    new DecompressionStream("gzip")
  );
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function ensureBoot(id) {
  if (bootPromise) return bootPromise;
  bootPromise = (async () => {
    // Everything in parallel: the compiler, its data, and Python-side tools.
    // clang.mjs is imported from its real same-origin URL (not a blob:) —
    // the Emscripten glue resolves relative paths against import.meta.url,
    // and a blob: base makes its URL constructor throw.
    const clangMjsUrl = new URL(BASE + "clang.mjs", self.location.origin).href;
    const [clangModule, wasmGz, tcTar, mpTar, wheel, arWheel] = await Promise.all([
      import(clangMjsUrl),
      fetchBytes("clang.wasm.gz", "downloading the C compiler (one-time, ~14 MB)…", id),
      fetchBytes("toolchain-data.tar.gz", "fetching headers + runtime libs…", id),
      fetchBytes("mp-natmod.tar.gz", "fetching MicroPython build tools…", id),
      fetchBytes("pyelftools.whl", "fetching ELF tooling…", id),
      // mpy_ld reads .a archives (compiler-rt builtins) through the `ar` package.
      fetchBytes("ar.whl", "fetching archive tooling…", id),
    ]);

    post({ type: "progress", id, note: "unpacking the compiler…" });
    const wasmBytes = await gunzip(wasmGz);
    const createClang = clangModule.default;

    post({ type: "progress", id, note: "booting Python tooling…" });
    const { loadPyodide } = await import(
      new URL("./pyodide/pyodide.js", self.location.href).href
    );
    // PYTHONHASHSEED pinned: mpy_ld's archive-member pulls are hash-order
    // dependent; a fixed seed keeps builds reproducible.
    const pyodide = await loadPyodide({
      indexURL: new URL("./pyodide/", self.location.href).href,
      env: { PYTHONHASHSEED: "0" },
    });
    pyodide.FS.mkdirTree("/tc");
    pyodide.unpackArchive(tcTar, "gztar", { extractDir: "/tc" });
    pyodide.FS.mkdirTree("/mp");
    pyodide.unpackArchive(mpTar, "gztar", { extractDir: "/mp" });
    pyodide.FS.mkdirTree("/pylib");
    pyodide.unpackArchive(wheel, "zip", { extractDir: "/pylib" });
    pyodide.unpackArchive(arWheel, "zip", { extractDir: "/pylib" });
    pyodide.runPython(`
import sys
sys.path.insert(0, "/pylib")
sys.path.insert(0, "/mp/mp/tools")
import elftools, ar  # fail fast if a wheel is broken
`);

    const cc1 = JSON.parse(
      pyodide.runPython(`open("/tc/cc1-args.json").read()`)
    );

    // Snapshot the header/data trees once; each clang instance gets copies.
    const tcFiles = new Map(); // path under /tc or /mp -> Uint8Array
    const walk = (dir) => {
      for (const entry of pyodide.FS.readdir(dir)) {
        if (entry === "." || entry === "..") continue;
        const full = `${dir}/${entry}`;
        const stat = pyodide.FS.stat(full);
        if (pyodide.FS.isDir(stat.mode)) walk(full);
        else tcFiles.set(full, pyodide.FS.readFile(full));
      }
    };
    walk("/tc/include");
    walk("/mp/mp/py");

    return { pyodide, createClang, wasmBytes, cc1, tcFiles };
  })().catch((err) => {
    bootPromise = null; // a transient fetch failure must not poison the worker
    throw err;
  });
  boot = await bootPromise;
  return boot;
}

// --- helpers -------------------------------------------------------------------

// Run a MicroPython tool script (mpy_ld.py / mpy-tool.py) as __main__ inside
// Pyodide, capturing stdout+stderr and the SystemExit code.
function runTool(pyodide, argvJson) {
  pyodide.globals.set("_tool_argv_json", argvJson);
  return pyodide.runPython(`
import io, json, runpy, sys, contextlib
_argv = json.loads(_tool_argv_json)
_buf = io.StringIO()
_code = 0
_old = sys.argv
sys.argv = _argv
try:
    with contextlib.redirect_stdout(_buf), contextlib.redirect_stderr(_buf):
        try:
            runpy.run_path(_argv[0], run_name="__main__")
        except SystemExit as e:
            _code = 0 if e.code in (None, 0) else int(e.code) if isinstance(e.code, int) else 1
finally:
    sys.argv = _old
json.dumps({"code": _code, "output": _buf.getvalue()})
`);
}

const b64OfBytes = (bytes) => {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
};

// clang stderr -> structured diagnostics, file paths mapped back to the
// project's names (sources are staged flat; user line numbers are unchanged).
function parseDiagnostics(raw, mod) {
  const out = [];
  const re = /^([^\s:]+):(\d+):(\d+):\s+(error|warning|fatal error):\s+(.*)$/gm;
  let m;
  while ((m = re.exec(raw))) {
    let [, file, line, column, severity, message] = m;
    line = Number(line);
    if (file.endsWith(`${mod}.c`)) {
      file = `native/${mod}.c`;
    } else if (/^[A-Za-z0-9_]+\.h$/.test(file)) {
      file = `native/${file}`;
    } else if (!file.startsWith("native/")) {
      file = null;
    }
    out.push({
      file,
      line: file ? line : null,
      column: file ? Number(column) : null,
      severity: severity === "warning" ? "warning" : "error",
      message,
    });
  }
  return out;
}

// Scrub worker-internal paths from raw output before it reaches the UI.
const scrub = (text, mod) =>
  text
    .replaceAll(`/work/${mod}/`, "")
    .replaceAll(`build/${mod}.c`, `native/${mod}.c`)
    .replaceAll("/mp/mp/", "micropython/");

// --- the compile ------------------------------------------------------------------

async function compileModule(bootState, mod, sources) {
  const { pyodide, createClang, wasmBytes, cc1, tcFiles } = bootState;
  const work = `/work/${mod}`;
  const py = pyodide;

  // Fresh staging dir in the Pyodide FS.
  py.runPython(`
import os, shutil
shutil.rmtree(${JSON.stringify(work)}, ignore_errors=True)
os.makedirs(${JSON.stringify(work)} + "/build")
`);

  // Sources land flat (native/foo.c -> foo.c) exactly like the reference
  // pipeline. No padding tricks: the bundled mpy_ld carries the esp-clang
  // patch (see native-build/browser/mpy_ld_esp_clang.patch) that accepts
  // mpy_init at .text+0 and computes l32r slots purely from the RELA
  // relocations LLVM emits.
  let mainText = null;
  for (const [path, text] of Object.entries(sources)) {
    const flat = path.replace(/^native\//, "");
    if (flat === `${mod}.c`) {
      mainText = text;
      py.FS.writeFile(`${work}/build/${mod}.c`, mainText);
    } else {
      py.FS.writeFile(`${work}/${flat}`, text);
    }
  }
  if (mainText == null) throw new Error(`missing native/${mod}.c`);

  // 1. qstr/config preprocess (mpy_ld --preprocess), like dynruntime.mk.
  let step = JSON.parse(
    runTool(py, JSON.stringify([
      "/mp/mp/tools/mpy_ld.py", "--arch", "xtensawin", "--preprocess",
      "-o", `${work}/build/${mod}.config.h`, `${work}/build/${mod}.c`,
    ]))
  );
  if (step.code !== 0) {
    return { ok: false, raw: scrub(step.output, mod), diagnostics: [] };
  }

  // 2. clang.wasm: fresh instance per compile (the validated pattern).
  let stderrText = "";
  const clang = await createClang({
    print: (s) => (stderrText += s + "\n"),
    printErr: (s) => (stderrText += s + "\n"),
    wasmBinary: wasmBytes,
    // Belt and braces: only .gz exists on the server, so any code path that
    // ignores wasmBinary must never fetch the bare path.
    locateFile: (file) => BASE + file,
    noInitialRun: true,
  });
  clang.FS.mkdirTree("/rsrc/include");
  clang.FS.mkdirTree("/sysinc");
  clang.FS.mkdirTree("/mp/py");
  for (const [path, bytes] of tcFiles) {
    let dest = null;
    if (path.startsWith("/tc/include/clang/")) {
      dest = "/rsrc/include/" + path.slice("/tc/include/clang/".length);
    } else if (path.startsWith("/tc/include/newlib/")) {
      dest = "/sysinc/" + path.slice("/tc/include/newlib/".length);
    } else if (path.startsWith("/mp/mp/py/")) {
      dest = "/mp/py/" + path.slice("/mp/mp/py/".length);
    }
    if (!dest) continue;
    const dir = dest.slice(0, dest.lastIndexOf("/"));
    clang.FS.mkdirTree(dir);
    clang.FS.writeFile(dest, bytes);
  }
  clang.FS.mkdirTree("/job/build");
  clang.FS.writeFile(`/job/build/${mod}.c`, mainText);
  clang.FS.writeFile(
    `/job/build/${mod}.config.h`,
    py.FS.readFile(`${work}/build/${mod}.config.h`)
  );
  for (const [path, text] of Object.entries(sources)) {
    const flat = path.replace(/^native\//, "");
    if (flat !== `${mod}.c`) clang.FS.writeFile(`/job/${flat}`, text);
  }
  clang.FS.chdir("/job");

  const args = cc1.targets[CPU].map((a) =>
    a
      .replaceAll("{MAIN}", `${mod}.c`)
      .replaceAll("{RESOURCE}", "/rsrc")
      .replaceAll("{MP}", "/mp")
      .replaceAll("{SYSROOT_INC}", "/sysinc")
      .replaceAll("{SRCDIR}", ".")
      .replaceAll("{CONFIG_H}", `build/${mod}.config.h`)
      .replaceAll("{OUT}", `build/${mod}.o`)
      .replaceAll("{IN}", `build/${mod}.c`)
  );
  let rc;
  try {
    rc = clang.callMain(args);
  } catch (err) {
    rc = -1;
    stderrText += `\nclang crashed: ${err?.message || err}`;
  }
  if (rc !== 0) {
    return {
      ok: false,
      raw: scrub(stderrText, mod),
      diagnostics: parseDiagnostics(stderrText, mod),
    };
  }
  py.FS.writeFile(`${work}/build/${mod}.o`, clang.FS.readFile(`/job/build/${mod}.o`));

  // 3. object post-processing: section rename + literal RELA addends.
  step = JSON.parse(
    runTool(py, JSON.stringify([
      "/mp/mp/tools/postprocess_natmod.py", `${work}/build/${mod}.o`,
    ]))
  );
  if (step.code !== 0) {
    return { ok: false, raw: scrub(stderrText + step.output, mod), diagnostics: [] };
  }

  // 4. link (compiler-rt in place of libgcc) + merge, from the work dir so
  // the embedded source-name qstr matches the reference pipeline.
  py.runPython(`import os; os.chdir(${JSON.stringify(work)})`);
  try {
    step = JSON.parse(
      runTool(py, JSON.stringify([
        "/mp/mp/tools/mpy_ld.py", "--arch", "xtensawin",
        "--qstrs", `build/${mod}.config.h`,
        "-l", `/tc/lib/${CPU}/libclang_rt.builtins.a`,
        "-l", `/tc/lib/${CPU}/libm.a`,
        "-o", `build/${mod}.native.mpy`, `build/${mod}.o`,
      ]))
    );
    if (step.code !== 0) {
      return {
        ok: false,
        raw: scrub(stderrText + step.output, mod),
        diagnostics: [{
          file: null, line: null, column: null, severity: "error",
          message: scrub(step.output, mod).trim().split("\n").pop() || "link failed",
        }],
      };
    }
    step = JSON.parse(
      runTool(py, JSON.stringify([
        "/mp/mp/tools/mpy-tool.py", "--merge",
        "-o", `${mod}.mpy`, `build/${mod}.native.mpy`,
      ]))
    );
    if (step.code !== 0) {
      return { ok: false, raw: scrub(stderrText + step.output, mod), diagnostics: [] };
    }
  } finally {
    py.runPython(`import os; os.chdir("/")`);
  }

  const mpy = py.FS.readFile(`${work}/${mod}.mpy`);
  return { ok: true, raw: scrub(stderrText, mod), mpy };
}

async function handleCompile(msg) {
  const { id, modules } = msg;
  let response;
  try {
    const bootState = await ensureBoot(id);
    const artifacts = {};
    const diagnostics = [];
    let raw = "";
    let success = true;
    for (const m of modules) {
      post({ type: "progress", id, note: `compiling native/${m.name}.c…` });
      const result = await compileModule(bootState, m.name, m.sources);
      raw += (raw ? "\n" : "") + `=== ${m.name} ===\n` + result.raw;
      diagnostics.push(...(result.diagnostics || []));
      if (!result.ok) {
        success = false;
        break; // no partial artifact sets
      }
      artifacts[`${m.name}.mpy`] = b64OfBytes(result.mpy);
    }
    response = {
      success,
      artifacts: success ? artifacts : {},
      diagnostics,
      rawOutput: raw,
      toolchain: {
        id: BROWSER_TOOLCHAIN_ID,
        micropython: "v1.28.0",
        clang: "esp-19.1.2_20250312",
        arch: "xtensawin",
        mpy: "6.3",
      },
    };
  } catch (err) {
    response = {
      success: false,
      artifacts: {},
      diagnostics: [],
      rawOutput: String(err?.stack || err),
      error: String(err?.message || err),
    };
  }
  post({ type: "result", id, response });
}

self.onmessage = (ev) => {
  const msg = ev.data;
  if (msg?.type === "compile") void handleCompile(msg);
};
