// test-native-preview.mjs — the C-in-the-preview path: boot.py must load a
// REAL compiled C module (a wasm CPython extension, built from an unchanged
// native/<mod>.c against the dynruntime→CPython shim) and run it in the
// simulator, with no Python twin anywhere. The fixtures under test-fixtures/
// are the actual side modules produced by the shim pipeline (fastcode etc.).
//
// dist-dependent (needs the built badge tree + pyodide), like test-runtime.mjs.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadPyodide } from "./dist/pyodide/pyodide.js";

process.on("uncaughtException", (e) => { console.error(`FAIL: ${e?.message || e}`); process.exit(1); });
process.on("unhandledRejection", (e) => { console.error(`FAIL: ${e?.message || e}`); process.exit(1); });

const noop = () => {};
let nextPtr = 0x1000;
const alloc = (n = 64) => { const p = nextPtr; nextPtr += Math.max(Number(n) || 0, 64) + 16; return p; };
const chost = {
  e: {
    malloc: alloc, free: noop,
    ctx_new_for_framebuffer: () => alloc(), ctx_new_drawlist: () => alloc(),
    ctx_apply_transform: noop, ctx_define_texture: noop, ctx_draw_texture: noop,
    ctx_text_width: () => 0, ctx_x: () => 0, ctx_y: () => 0, ctx_logo: noop,
    ctx_destroy: noop, ctx_render_ctx: noop,
  },
  parse: noop, textWidth: () => 0, defineTexture: (_c, eid) => String(eid), drawTexture: noop,
  image: noop, nowMs: () => performance.now(), buttons: () => 0, acc: () => 0,
  imu: (i) => (i === 2 ? 9.81 : 0), blit: noop, noteRender: noop, noteDraw: noop,
  noteUpdate: noop, frameReset: noop, paceWait: () => 0, setLeds: noop,
  appError: noop,
};

const pyodide = await loadPyodide({ indexURL: "./dist/pyodide/" });
pyodide.registerJsModule("chost", chost);
const tree = readFileSync("./dist/badge-tree.zip");
pyodide.unpackArchive(new Uint8Array(tree.buffer, tree.byteOffset, tree.byteLength), "zip", { extractDir: "/badge" });
pyodide.runPython(readFileSync("./dist/boot.py", "utf8"));

const installNative = pyodide.globals.get("install_native_module");
const swap = pyodide.globals.get("swap_app");

// The ABI suffix boot.py chose must match the fixtures' names, or CPython's
// import machinery won't find the extension.
const suffix = pyodide.runPython("import importlib.machinery as m; m.EXTENSION_SUFFIXES[0]");
assert.equal(suffix, ".cpython-314-wasm32-emscripten.so", "Pyodide extension suffix matches fixtures");

// Install the real compiled fastcode module (built from an unchanged
// native/fastcode.c — no .py twin exists).
const soBytes = readFileSync("./test-fixtures/fastcode.cpython-314-wasm32-emscripten.so");
installNative("fastcode", pyodide.toPy(new Uint8Array(soBytes)));

const app = `
import app
import fastcode

class Native(app.App):
    def __init__(self, config=None):
        super().__init__()
        self.answer = fastcode.add(20, 22)
    def update(self, delta_ms):
        return False
    def draw(self, ctx):
        pass

__app_export__ = Native
`;
const bundle = JSON.stringify({ __tlp_files__: 1, files: { "app.py": app, "native/fastcode.c": "// unchanged\n" } });
pyodide.globals.set("_b", bundle);
assert.equal(pyodide.runPython("swap_app(_b, generation=1)"), true, "app importing the compiled C module runs");
assert.equal(pyodide.runPython("_state['app'].answer"), 42, "fastcode.add(20,22) == 42 from REAL compiled C");
assert.ok(
  pyodide.runPython("import fastcode; fastcode.__file__").endsWith(".so"),
  "the module is the compiled .so, not a Python twin"
);

// A rebuild (new bytes for the same name) is picked up on the next swap:
// install a different real module's bytes would change behaviour, but here we
// prove the purge path — reinstalling and re-importing yields a fresh module
// object (module identity changes across install).
const idBefore = pyodide.runPython("import fastcode; id(fastcode)");
installNative("fastcode", pyodide.toPy(new Uint8Array(soBytes)));
pyodide.runPython("swap_app(_b, carry=False, generation=2)");
const idAfter = pyodide.runPython("import fastcode; id(fastcode)");
assert.notEqual(idBefore, idAfter, "reinstall + swap re-imports the module (rebuild is picked up)");

// A C module whose .so has NOT been installed: import fails, the swap is
// rejected, the previous good app keeps running (no twin, no stub).
const missing = JSON.stringify({ __tlp_files__: 1, files: {
  "app.py": app.replace("import fastcode", "import notbuilt"),
  "native/notbuilt.c": "// not compiled\n",
} });
pyodide.globals.set("_m", missing);
assert.equal(pyodide.runPython("swap_app(_m, carry=False, generation=3)"), false, "un-built C module cannot run; swap rejected");
assert.equal(pyodide.runPython("_state['app'].answer"), 42, "previous good app still running after rejected swap");

// Removing a C module from the project deletes its stale .so so a later
// import can't resolve against it.
const gone = JSON.stringify({ __tlp_files__: 1, files: { "app.py": app.replace("import fastcode", "pass  # no native"), } });
pyodide.globals.set("_g", gone);
pyodide.runPython("swap_app(_g, carry=False, generation=4)");
assert.equal(
  pyodide.runPython("import os; os.path.exists('/live-native/fastcode.cpython-314-wasm32-emscripten.so')"),
  false,
  "removing native/fastcode.c drops its compiled .so"
);

await pyodide.runPythonAsync(`_state['input_task'].cancel(); _state['task'].cancel(); import asyncio; await asyncio.sleep(0)`);
console.log("PASS: native C module runs in the preview as real compiled code (no twin)");
process.exit(0);
