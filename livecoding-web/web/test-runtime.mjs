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

// --- multi-file bundles (Python modules) --------------------------------------
// C modules run as compiled code (covered by test-native-preview.mjs with a
// real .so); here we exercise a plain Python sibling module and the per-edit
// re-import that keeps the live preview honest.

const helperApp = `
import app
import helper

class Multi(app.App):
    def __init__(self, config=None):
        super().__init__()
        self.answer = helper.add(20, 22)

    def update(self, delta_ms):
        return False

    def draw(self, ctx):
        pass

__app_export__ = Multi
`;
const bundleWith = (helper) => JSON.stringify({
  __tlp_files__: 1,
  files: { "app.py": helperApp, "helper.py": helper },
});

appErrors.length = 0;
pyodide.globals.set("_b3", bundleWith("def add(a, b):\n    return a + b\n"));
assert.equal(pyodide.runPython("swap_app(_b3, generation=3)"), true, "multi-file bundle starts");
assert.equal(pyodide.runPython("_state['app'].answer"), 42, "sibling Python module imported + used");

// Editing the module must be picked up on the next swap (module purge).
// carry=False: `answer` is scalar state a carrying swap would migrate and mask.
pyodide.globals.set("_b4", bundleWith("def add(a, b):\n    return a + b + 1\n"));
assert.equal(pyodide.runPython("swap_app(_b4, carry=False, generation=4)"), true, "edited module swaps in");
assert.equal(pyodide.runPython("_state['app'].answer"), 43, "edited module re-imported, not cached in sys.modules");

// A C module whose .so has NOT been injected: import fails, swap rejected,
// last good app kept (no twin, no stub). The page compiles the module and
// injects it via install_native_module before the real swap.
const cBundle = JSON.stringify({
  __tlp_files__: 1,
  files: { "app.py": helperApp.replace("import helper", "import fastcode").replace("helper.add", "fastcode.add"),
    "native/fastcode.c": "// compiled separately\n" },
});
appErrors.length = 0;
pyodide.globals.set("_bc", cBundle);
assert.equal(
  pyodide.runPython("swap_app(_bc, carry=False, generation=5)"),
  false,
  "a C module with no injected .so cannot run; swap rejected",
);
assert.equal(pyodide.runPython("_state['app'].answer"), 43, "last good app kept after rejected swap");
assert.equal(appErrors.at(-1).file, "app.py", "error pinned to app.py's import line");

// Runtime crash attribution: an error INSIDE a sibling Python module names it.
appErrors.length = 0;
pyodide.globals.set("_b6", bundleWith("def add(a, b):\n    raise ValueError('boom')\n"));
assert.equal(pyodide.runPython("swap_app(_b6, carry=False, generation=6)"), false, "module crash rejects the swap");
assert.equal(appErrors.at(-1).file, "helper.py", "error attributed to the module file");
assert.equal(appErrors.at(-1).line, 2, "at the raising line");

await pyodide.runPythonAsync(`
_state["input_task"].cancel()
_state["task"].cancel()
await asyncio.sleep(0)
`);

console.log("PASS: latest badge cold boot and transactional CAP rejection");
console.log("PASS: multi-file bundles (Python module import, purge, attribution)");
process.exit(0);
