import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { loadPyodide } from "./dist/pyodide/pyodide.js";

// Pyodide's generated runtime is one minified line; Node's default uncaught
// exception display would print that entire line and hide the useful message.
process.on("uncaughtException", (error) => {
  console.error(`FAIL: ${error?.message || error}`);
  process.exit(1);
});
process.on("unhandledRejection", (error) => {
  console.error(`FAIL: ${error?.message || error}`);
  process.exit(1);
});

const EXPECTED_BADGE_COMMIT =
  "66ebec007c625a486adfd2855f3563b5c9d8a726";

const buildInfo = JSON.parse(readFileSync("./dist/build-info.json", "utf8"));
assert.equal(
  buildInfo.badge_commit,
  EXPECTED_BADGE_COMMIT,
  "runtime test must exercise the audited latest badge tree",
);

let nextPtr = 0x1000;
const alloc = (size = 64) => {
  const ptr = nextPtr;
  nextPtr += Math.max(Number(size) || 0, 64) + 16;
  return ptr;
};
const noop = () => {};
const appErrors = [];

const chost = {
  e: {
    malloc: alloc,
    free: noop,
    ctx_new_for_framebuffer: () => alloc(),
    ctx_new_drawlist: () => alloc(),
    ctx_apply_transform: noop,
    ctx_define_texture: noop,
    ctx_draw_texture: noop,
    ctx_text_width: () => 0,
    ctx_x: () => 0,
    ctx_y: () => 0,
    ctx_logo: noop,
    ctx_destroy: noop,
    ctx_render_ctx: noop,
  },
  parse: noop,
  textWidth: () => 0,
  defineTexture: (_ctx, eid) => String(eid),
  drawTexture: noop,
  image: noop,
  nowMs: () => performance.now(),
  buttons: () => 0,
  acc: () => 0,
  imu: (i) => (i === 2 ? 9.81 : 0),
  blit: noop,
  noteRender: noop,
  noteDraw: noop,
  noteUpdate: noop,
  frameReset: noop,
  paceWait: () => 0,
  setLeds: noop,
  appError(payload) {
    appErrors.push(JSON.parse(String(payload)));
  },
};

const pyodide = await loadPyodide({ indexURL: "./dist/pyodide/" });
pyodide.registerJsModule("chost", chost);
const badgeTree = readFileSync("./dist/badge-tree.zip");
pyodide.unpackArchive(
  new Uint8Array(badgeTree.buffer, badgeTree.byteOffset, badgeTree.byteLength),
  "zip",
  { extractDir: "/badge" },
);
pyodide.runPython(readFileSync("./dist/boot.py", "utf8"));
// The current upstream tip changes this convenience module's eventbus import;
// exercise it explicitly because it is not part of the editor's cold boot.
pyodide.runPython("import simple_tildagon");

const goodSource = `
import app

class Good(app.App):
    CAP = ["@audit"]

    def update(self, delta_ms):
        return False

    def draw(self, ctx):
        pass

__app_export__ = Good
`;

const malformedSource = `
import app

class Bad(app.App):
    CAP = [1]

    def update(self, delta_ms):
        return False

    def draw(self, ctx):
        pass

__app_export__ = Bad
`;

function snapshot() {
  return JSON.parse(
    pyodide.runPython(`
json.dumps({
    "state_app": id(_state["app"]) if _state["app"] is not None else None,
    "state_src": _state["src"],
    "apps": [id(app) for app in scheduler.apps],
    "foreground": [id(app) for app in scheduler.foreground_stack],
    "updates": sorted(id(app) for app in scheduler.update_tasks),
    "backgrounds": sorted(id(app) for app in scheduler.background_tasks),
    "manifests": {
        str(id(app)): sorted(
            entry["capability"]["identifier"]
            for entry in manifest.get("metadata", {}).get("providedCapabilities", [])
        )
        for app, manifest in scheduler.app_manifests.items()
    },
    "handler_owners": sorted(id(owner) for owner in eventbus.handlers),
    "async_handler_owners": sorted(id(owner) for owner in eventbus.async_handlers),
    "last_update_count": len(scheduler.last_update_times),
    "queue_length": len(eventbus.event_queue._queue),
    "queue_joined": eventbus.event_queue._jncnt,
})
`),
  );
}

pyodide.globals.set("_test_good_source", goodSource);
assert.equal(
  pyodide.runPython("swap_app(_test_good_source, generation=1)"),
  true,
  "known-good app should start",
);
await pyodide.runPythonAsync("await asyncio.sleep(0.15)");

const before = snapshot();
assert.equal(before.apps.length, 1, "good app should be the sole scheduled app");
assert.deepEqual(before.foreground, before.apps, "good app should be foreground");
assert.deepEqual(before.updates, before.apps, "good app should own one update task");
assert.deepEqual(
  before.backgrounds,
  before.apps,
  "good app should own its default background task",
);
assert.deepEqual(
  before.manifests[String(before.state_app)],
  ["https://tildagon.badge.emfcamp.org/capabilities/registry/audit"],
  "compact CAP should be registered by the upstream scheduler",
);

pyodide.globals.set("_test_malformed_source", malformedSource);
assert.equal(
  pyodide.runPython("swap_app(_test_malformed_source, generation=2)"),
  false,
  "malformed CAP must be rejected synchronously",
);
await pyodide.runPythonAsync("await asyncio.sleep(0.05)");

const after = snapshot();
assert.deepEqual(
  after,
  before,
  "rejected CAP must leave the complete last-good scheduler/eventbus state intact",
);
assert.equal(appErrors.length, 1, "CAP rejection should report one swap error");
assert.equal(appErrors[0].kind, "swap");
assert.match(appErrors[0].message, /replace|str/i);

// --- multi-file bundles -------------------------------------------------------

const multiApp = `
import app
import fastcode

class Multi(app.App):
    def __init__(self, config=None):
        super().__init__()
        self.answer = fastcode.add(20, 22)

    def update(self, delta_ms):
        return False

    def draw(self, ctx):
        pass

__app_export__ = Multi
`;
const fallback = "def add(a, b):\n    return a + b\n";
const multiBundle = JSON.stringify({
  __tlp_files__: 1,
  files: {
    "app.py": multiApp,
    "fastcode.py": fallback,
    "native/fastcode.c": "// irrelevant to the sim\n",
  },
});

appErrors.length = 0;
pyodide.globals.set("_test_multi_bundle", multiBundle);
assert.equal(
  pyodide.runPython("swap_app(_test_multi_bundle, generation=3)"),
  true,
  "multi-file bundle with a .py fallback should start",
);
assert.equal(
  pyodide.runPython("_state['app'].answer"),
  42,
  "the app should have imported and used the fallback module",
);

// Editing the fallback must be picked up on the next swap (module purge).
const fallback2 = "def add(a, b):\n    return a + b + 1\n";
const multiBundle2 = JSON.stringify({
  __tlp_files__: 1,
  files: {
    "app.py": multiApp,
    "fastcode.py": fallback2,
    "native/fastcode.c": "// irrelevant to the sim\n",
  },
});
// carry=False: `answer` is scalar state, which a carrying swap would (by
// design) migrate from the running instance and mask the re-import.
pyodide.globals.set("_test_multi_bundle2", multiBundle2);
assert.equal(
  pyodide.runPython("swap_app(_test_multi_bundle2, carry=False, generation=4)"),
  true,
  "edited fallback should swap in",
);
assert.equal(
  pyodide.runPython("_state['app'].answer"),
  43,
  "the edited fallback module must be re-imported, not served from sys.modules",
);

// A C module WITHOUT a fallback: the stub's ImportError must reject the swap
// (old app keeps running) and attribute the error to app.py's import line.
const noFallbackBundle = JSON.stringify({
  __tlp_files__: 1,
  files: { "app.py": multiApp, "native/fastcode.c": "// no fallback\n" },
});
appErrors.length = 0;
pyodide.globals.set("_test_nofb_bundle", noFallbackBundle);
assert.equal(
  pyodide.runPython("swap_app(_test_nofb_bundle, generation=5)"),
  false,
  "a C module without a fallback cannot run in the preview",
);
assert.equal(appErrors.length, 1);
assert.match(appErrors[0].message, /C module/, "stub explains the situation");
assert.match(appErrors[0].message, /fastcode\.py/, "stub suggests the fallback");
assert.equal(appErrors[0].file, "app.py", "error pinned to app.py's import");
assert.equal(
  pyodide.runPython("_state['app'].answer"),
  43,
  "the previous good app must keep running after the rejected swap",
);

// Runtime crash attribution: an error INSIDE the fallback module names it.
const crashyFallback = "def add(a, b):\n    raise ValueError('boom from module')\n";
const crashyBundle = JSON.stringify({
  __tlp_files__: 1,
  files: { "app.py": multiApp, "fastcode.py": crashyFallback },
});
appErrors.length = 0;
pyodide.globals.set("_test_crashy_bundle", crashyBundle);
assert.equal(
  pyodide.runPython("swap_app(_test_crashy_bundle, generation=6)"),
  false,
  "constructor crash via the module rejects the swap",
);
assert.equal(appErrors[0].file, "fastcode.py", "error attributed to the module file");
assert.equal(appErrors[0].line, 2, "at the raising line");

// Fallback parity: the C module exports add+mul, the fallback only add.
// The swap succeeds (preview runs what it has) but the drift is called out,
// in both directions.
const parityBundle = JSON.stringify({
  __tlp_files__: 1,
  files: {
    "app.py": multiApp,
    "fastcode.py": "def add(a, b):\n    return a + b\n\ndef only_here(x):\n    return x\n",
    "native/fastcode.c":
      "#include \"py/dynruntime.h\"\n" +
      "// mp_store_global(MP_QSTR_add, ...); mp_store_global(MP_QSTR_mul, ...)\n" +
      "mp_obj_t mpy_init(mp_obj_fun_bc_t *self, size_t n_args, size_t n_kw, mp_obj_t *args) {\n" +
      "    MP_DYNRUNTIME_INIT_ENTRY\n" +
      "    mp_store_global(MP_QSTR_add, MP_OBJ_FROM_PTR(&add_obj));\n" +
      "    mp_store_global(MP_QSTR_mul, MP_OBJ_FROM_PTR(&mul_obj));\n" +
      "    MP_DYNRUNTIME_INIT_EXIT\n" +
      "}\n",
  },
});
pyodide.globals.set("_test_parity_bundle", parityBundle);
assert.equal(
  pyodide.runPython("swap_app(_test_parity_bundle, carry=False, generation=7)"),
  true,
  "drifted fallback still runs in the preview",
);
const parityWarnings = pyodide.runPython(
  "import json; json.dumps(_state['parity_warnings'])"
);
const warnings = JSON.parse(parityWarnings);
assert.equal(warnings.length, 2, "both drift directions reported");
assert.match(warnings[0], /missing mul/, "C-only export reported");
assert.match(warnings[1], /only_here/, "fallback-only name reported");

// The aligned demo-style project reports nothing.
pyodide.globals.set("_test_clean_bundle", multiBundle);
pyodide.runPython("swap_app(_test_clean_bundle, carry=False, generation=8)");
assert.equal(
  pyodide.runPython("len(_state['parity_warnings'])"),
  0,
  "aligned fallback yields no warnings",
);

await pyodide.runPythonAsync(`
_state["input_task"].cancel()
_state["task"].cancel()
await asyncio.sleep(0)
`);

console.log("PASS: latest badge cold boot and transactional CAP rejection");
console.log("PASS: multi-file bundles (fallback import, purge, stub, attribution)");
console.log("PASS: fallback/C API-surface parity warnings");
process.exit(0);
