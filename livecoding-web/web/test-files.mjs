import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MAIN_FILE,
  isBundle,
  parseBundle,
  makeBundle,
  listFiles,
  moduleNameError,
  fileNameError,
  cModules,
  pyModules,
  badgePyFiles,
  moduleNameConflicts,
  mainSource,
  cModuleTemplate,
} from "./src/files.js";
import * as store from "./src/store.js";
import {
  buildWriteAppScript,
  buildFlashScript,
  isValidAppFileName,
  bytesToB64,
} from "./src/badge-scripts.js";

// --- bundle format ------------------------------------------------------------

// A single-file project IS its app.py text — byte-for-byte. This is the
// compatibility contract with pre-multi-file drafts, share links and
// stability tracking.
const plain = "import app\nclass A(app.App):\n    pass\n";
assert.equal(makeBundle({ [MAIN_FILE]: plain }), plain);
assert.equal(isBundle(plain), false);
assert.deepEqual(parseBundle(plain), { [MAIN_FILE]: plain });

// Multi-file round trip, stable ordering. A C module + a distinct Python
// helper (no name clash — a .py can't share a name with a C module).
const files = {
  "native/fastcode.c": "// c\n",
  [MAIN_FILE]: "import fastcode\n",
  "helper.py": "def add(a, b):\n    return a + b\n",
};
const bundle = makeBundle(files);
assert.ok(isBundle(bundle));
assert.deepEqual(parseBundle(bundle), files);
assert.equal(makeBundle(parseBundle(bundle)), bundle, "round trip is stable");
assert.deepEqual(listFiles(files), [MAIN_FILE, "helper.py", "native/fastcode.c"]);

// Malformed JSON degrades to a one-file project holding the raw text.
const mangled = '{"__tlp_files__": 1, "files": {'; // truncated
assert.deepEqual(parseBundle(mangled), { [MAIN_FILE]: mangled });

// A Python file can never be mistaken for a bundle: user code that merely
// CONTAINS the magic string doesn't start with it.
assert.equal(isBundle(`x = '{"__tlp_files__"'`), false);

// Empty and non-string degrade safely.
assert.deepEqual(parseBundle(""), { [MAIN_FILE]: "" });
assert.deepEqual(parseBundle(null), { [MAIN_FILE]: "" });

// --- name validation -----------------------------------------------------------

assert.equal(moduleNameError("fastcode"), null);
assert.equal(moduleNameError("f_1"), null);
for (const bad of ["", "Fast", "1x", "a-b", "a.b", "a/b", "..", "x".repeat(33)]) {
  assert.ok(moduleNameError(bad), `module name rejected: ${JSON.stringify(bad)}`);
}
// Reserved names that would shadow firmware/stdlib modules.
for (const reserved of ["app", "sys", "time", "ctx", "machine", "system"]) {
  assert.ok(moduleNameError(reserved), `reserved: ${reserved}`);
}

assert.equal(fileNameError(MAIN_FILE), null);
assert.equal(fileNameError("helpers.py"), null);
assert.equal(fileNameError("native/fastcode.c"), null);
assert.equal(fileNameError("native/fastcode.h"), null);
// Traversal and absolute paths cannot be expressed at all.
for (const bad of [
  "../evil.py",
  "native/../../evil.c",
  "/etc/passwd",
  "native/sub/dir.c",
  "a/b.py",
  "..py",
  "native/..c",
  "app.mpy", // generated artifact, not editable source
  "fastcode.mpy",
  "NATIVE/x.c",
]) {
  assert.ok(fileNameError(bad), `file name rejected: ${JSON.stringify(bad)}`);
}

// --- project structure helpers ---------------------------------------------------

assert.deepEqual(cModules(files), [{ name: "fastcode", path: "native/fastcode.c" }]);
assert.deepEqual(pyModules(files), [{ name: "helper", path: "helper.py" }]);
assert.equal(mainSource(files), "import fastcode\n");

// badgePyFiles = app.py + real Python modules (no twins exist any more).
assert.deepEqual(badgePyFiles(files).map((f) => f.name), [MAIN_FILE, "helper.py"]);

// A .py module may NOT share a name with a C module (it would shadow the
// compiled .mpy on the badge and both claim `import <name>`).
assert.deepEqual(moduleNameConflicts(files), [], "distinct names: no conflict");
assert.deepEqual(
  moduleNameConflicts({ [MAIN_FILE]: "", "native/fastcode.c": "", "fastcode.py": "" }),
  ["fastcode"],
  "a .py sharing a C module's name is a conflict"
);

// Template: correct import name, v1.28 mpy_init signature.
const tpl = cModuleTemplate("fastcode");
assert.match(tpl, /native\/fastcode\.c/);
assert.match(tpl, /mp_obj_t mpy_init\(mp_obj_fun_bc_t \*self/);
assert.match(tpl, /MP_DYNRUNTIME_INIT_ENTRY/);

// --- store: multi-file snippets + drafts round trip --------------------------------

const snip = store.saveSnippet({ name: "with c", code: bundle });
assert.equal(snip.code, "import fastcode\n", "storage keeps app.py in .code");
assert.deepEqual(Object.keys(snip.files).sort(), ["helper.py", "native/fastcode.c"]);
assert.equal(store.snippetBundle(store.getSnippet(snip.id)), bundle);

// Plain snippets don't grow a files field (legacy shape preserved).
const plainSnip = store.saveSnippet({ name: "plain", code: plain });
assert.equal(plainSnip.files, undefined);
assert.equal(store.snippetBundle(store.getSnippet(plainSnip.id)), plain);

// Updating a multi-file snippet to single-file drops the files field.
store.saveSnippet({ id: snip.id, name: "with c", code: plain });
assert.equal(store.getSnippet(snip.id).files, undefined);

store.setDraft("test:multi", bundle);
assert.equal(store.getDraft("test:multi"), bundle);
store.setDraft("test:plain", plain);
assert.equal(store.getDraft("test:plain"), plain);
store.clearDraft("test:multi");
assert.equal(store.getDraft("test:multi"), null);

// exportAll v2 carries files.
const exported = JSON.parse(store.exportAll());
assert.equal(exported.version, 2);

// Backup round trip: export -> wipe -> import restores projects with their
// C files intact; a second import is a no-op (ids already present).
{
  const before = store.saveSnippet({ name: "roundtrip", code: bundle });
  const backup = store.exportAll();
  store.deleteSnippet(before.id);
  assert.equal(store.getSnippet(before.id), null);
  const { added } = store.importAll(backup);
  assert.ok(added >= 1, "import restored at least the deleted project");
  assert.equal(store.snippetBundle(store.getSnippet(before.id)), bundle);
  const again = store.importAll(backup);
  assert.equal(again.added, 0, "re-import adds nothing");
  assert.throws(() => store.importAll("{"), /invalid JSON/);
  assert.throws(() => store.importAll('{"format":"nope"}'), /unexpected format/);
}

// --- badge scripts: valid Python + binary-safe payloads -----------------------------

assert.ok(isValidAppFileName("app.py"));
assert.ok(isValidAppFileName("fastcode.mpy"));
assert.ok(!isValidAppFileName("native/fastcode.c"), "no subdirs on the badge");
assert.ok(!isValidAppFileName("../evil.py"));
assert.ok(!isValidAppFileName("a b.py"));

const mpyBytes = new Uint8Array([0x4d, 0x06, 0x2b, 0x1f, 0x00, 0xff, 0x80]);
assert.equal(
  atob(bytesToB64(mpyBytes)).split("").map((c) => c.charCodeAt(0)).join(","),
  "77,6,43,31,0,255,128",
  "binary payloads survive base64"
);

const writeScript = buildWriteAppScript({
  name: "myapp",
  files: [
    { path: "app.py", b64: bytesToB64(new TextEncoder().encode("x = 1\n")) },
    { path: "fastcode.mpy", b64: bytesToB64(mpyBytes) },
  ],
});
const flashScript = buildFlashScript({
  port: 3,
  name: 'we"ird$na\\me',
  vid: 0xcafe,
  pid: 0x7063,
  files: [
    { fname: "app.py", payload: new TextEncoder().encode('s = "a$b"\n') },
    { fname: "fastcode.mpy", payload: mpyBytes },
  ],
});
// Both generated scripts must be syntactically valid Python even with hostile
// names/payloads (they run on the badge over the raw REPL).
const dir = mkdtempSync(join(tmpdir(), "tlp-scripts-"));
for (const [fname, text] of [["write.py", writeScript], ["flash.py", flashScript]]) {
  const p = join(dir, fname);
  writeFileSync(p, text);
  execFileSync("python3", ["-c", `compile(open(${JSON.stringify(p)}).read(), "s", "exec")`]);
}

// --- client/server artifact-key parity ------------------------------------------
// The editor looks up prebuilt artifacts by the SAME content address the
// server writes them under; a drift here silently breaks every prebuilt
// lookup. Compute the key both ways and compare.
{
  const { artifactKey } = await import("./src/build.js");
  const project = {
    [MAIN_FILE]: "import fastcode\n",
    "native/fastcode.c": '#include "py/dynruntime.h"\n// é unicode too\n',
    "native/util.h": "#define X 1\n",
    "native/zmod.c": "// second module\n",
  };
  const clientKey = await artifactKey(project);
  const py = `
import json, sys
sys.path.insert(0, ${JSON.stringify(new URL("../native-build", import.meta.url).pathname)})
from build_natmod import request_hash
modules = [
    {"name": "fastcode", "sources": {"native/fastcode.c": ${JSON.stringify(project["native/fastcode.c"])}, "native/util.h": ${JSON.stringify(project["native/util.h"])}}},
    {"name": "zmod", "sources": {"native/zmod.c": ${JSON.stringify(project["native/zmod.c"])}, "native/util.h": ${JSON.stringify(project["native/util.h"])}}},
]
print(request_hash(modules))
`;
  const serverKey = execFileSync("python3", ["-c", py]).toString().trim();
  assert.equal(clientKey, serverKey, "client artifactKey must equal server request_hash");
}

console.log("PASS: multi-file project model (bundles, names, store, badge scripts)");
