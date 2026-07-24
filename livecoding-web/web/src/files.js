// files.js — the multi-file project model, as pure data helpers.
//
// A project is a map of file name -> text. "app.py" is always present and is
// the app entry point; everything else is optional: extra Python modules
// ("util.py") and C native modules ("native/fastcode.c"). A C module runs as
// real compiled code in both places — WebAssembly in the preview, an Xtensa
// .mpy on the badge — so there is no separate Python stand-in to keep in sync.
//
// The rest of the editor (run-state tracking, drafts, recovery, previews)
// keys everything on ONE source string. Rather than teach every one of those
// code paths about file maps, a project travels as a "bundle" string:
//
//   - a project that is only app.py serializes to exactly that file's text —
//     byte-for-byte what the editor shipped before multi-file support, so
//     old drafts, share links and stability tracking are unaffected;
//   - anything richer serializes to a single JSON document that starts with
//     the unmistakable BUNDLE_MAGIC prefix.
//
// Python source can't begin with `{"__tlp_files__":` (that's a dict displayed
// nowhere) and JSON.stringify never emits leading whitespace, so the sniff is
// unambiguous in both directions.

export const MAIN_FILE = "app.py";
const BUNDLE_MAGIC = '{"__tlp_files__"';

export function isBundle(text) {
  return typeof text === "string" && text.startsWith(BUNDLE_MAGIC);
}

// bundle string -> {name: text}. Plain Python text is an app.py-only project.
// Malformed JSON (a hand-edited draft, a truncated share) degrades to a
// one-file project holding the raw text: the user sees their bytes, not a
// crash.
export function parseBundle(text) {
  if (!isBundle(text)) return { [MAIN_FILE]: String(text ?? "") };
  try {
    const parsed = JSON.parse(text);
    const files = parsed?.files;
    if (!files || typeof files !== "object" || Array.isArray(files)) {
      return { [MAIN_FILE]: text };
    }
    const out = {};
    for (const [name, body] of Object.entries(files)) {
      if (typeof body === "string") out[name] = body;
    }
    if (typeof out[MAIN_FILE] !== "string") out[MAIN_FILE] = "";
    return out;
  } catch {
    return { [MAIN_FILE]: text };
  }
}

// {name: text} -> bundle string. Stable key order so identical projects hash
// identically wherever they're assembled.
export function makeBundle(files) {
  const names = listFiles(files);
  if (names.length === 1 && names[0] === MAIN_FILE) return files[MAIN_FILE] ?? "";
  const ordered = {};
  for (const name of names) ordered[name] = files[name];
  return JSON.stringify({ __tlp_files__: 1, files: ordered });
}

// Project file names in display order: app.py first, then the rest sorted.
export function listFiles(files) {
  const names = Object.keys(files).filter((n) => typeof files[n] === "string");
  names.sort((a, b) => {
    if (a === MAIN_FILE) return -1;
    if (b === MAIN_FILE) return 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
  if (!names.includes(MAIN_FILE)) names.unshift(MAIN_FILE);
  return names;
}

// --- file/module naming ------------------------------------------------------
//
// Names the badge, MicroPython's importer, FAT/littlefs and our own tar/zip
// writers all agree on. Module names double as Python identifiers.

// Modules that already exist in the firmware, the simulator fakes, or
// MicroPython itself. A user module with one of these names would shadow (or
// be shadowed by) the real thing depending on sys.path order — reject early
// instead of debugging that on a badge.
const RESERVED_MODULES = new Set([
  "app", "ctx", "display", "main", "boot", "sim", "chost",
  "sys", "os", "io", "gc", "time", "math", "cmath", "json", "re", "random",
  "struct", "binascii", "hashlib", "heapq", "select", "socket", "ssl",
  "asyncio", "machine", "micropython", "network", "bluetooth", "esp", "esp32",
  "framebuf", "collections", "errno", "platform", "array", "builtins",
  "events", "system", "frontboards", "tildagon", "tildagonos", "imu", "ota",
  "power", "settings", "shapes", "wifi", "requests", "neopixel", "mip",
  "aioble", "aiorepl", "typing",
]);

const MODULE_RE = /^[a-z][a-z0-9_]{0,31}$/;

// Validate a prospective Python/C module name. Returns null if fine, else a
// human-readable reason.
export function moduleNameError(name) {
  if (typeof name !== "string" || !name.length) return "give the module a name";
  if (!MODULE_RE.test(name)) {
    return "module names are lowercase letters, digits and _ (starting with a letter, max 32 chars)";
  }
  if (RESERVED_MODULES.has(name)) {
    return `“${name}” already exists on the badge — pick another name`;
  }
  return null;
}

// The complete set of file shapes a project may contain. Everything is
// relative, single-level, and built from an already-validated module name —
// no separators to traverse, nothing absolute.
export function fileNameError(name) {
  if (typeof name !== "string" || name.length === 0) return "empty file name";
  if (name.length > 64) return "file name too long";
  if (name === MAIN_FILE) return null;
  let m = /^native\/([^/]+)\.c$/.exec(name);
  if (m) return moduleNameError(m[1]);
  m = /^native\/([^/]+)\.h$/.exec(name);
  if (m) return moduleNameError(m[1]);
  m = /^([^/]+)\.py$/.exec(name);
  if (m) return moduleNameError(m[1]);
  return "expected app.py, <module>.py, native/<module>.c or native/<module>.h";
}

// The C modules of a project: [{ name, path }] for every native/<name>.c.
export function cModules(files) {
  const out = [];
  for (const path of listFiles(files)) {
    const m = /^native\/([^/]+)\.c$/.exec(path);
    if (m) out.push({ name: m[1], path });
  }
  return out;
}

// Python modules (excluding app.py): [{ name, path }].
export function pyModules(files) {
  const out = [];
  for (const path of listFiles(files)) {
    const m = /^([^/]+)\.py$/.exec(path);
    if (m && path !== MAIN_FILE) out.push({ name: m[1], path });
  }
  return out;
}

export const hasCModules = (files) => cModules(files).length > 0;

// A .py module and a C module can't share a name: on the badge the .py would
// shadow the compiled .mpy, and in the preview they'd both claim `import
// <name>`. Returns the conflicting names (empty if none).
export function moduleNameConflicts(files) {
  const c = new Set(cModules(files).map((m) => m.name));
  return pyModules(files).map((m) => m.name).filter((n) => c.has(n));
}

// The app.py text (the only part legacy code paths like slimPython care about).
export function mainSource(files) {
  return files[MAIN_FILE] ?? "";
}

// The Python files that belong ON THE BADGE: app.py plus every .py module.
// (There are no simulator "twins" — a C module runs as REAL compiled code in
// the preview too, so a <mod>.py that shadows <mod>.mpy would only ever be a
// mistake. Name validation keeps a .py from colliding with a C module.)
export function badgePyFiles(files) {
  const out = [{ name: MAIN_FILE, text: mainSource(files) }];
  for (const { path } of pyModules(files)) {
    out.push({ name: path, text: files[path] });
  }
  return out;
}

// --- templates ----------------------------------------------------------------

// On the badge an app is imported as a package ("apps.<name>.app", or
// "hexpansion_<port>.app" from a mounted hexpansion) and its directory is
// NOT on sys.path — so a sibling module (fastcode.mpy, helpers.py) wouldn't
// be importable. This shim derives the app's directory from __name__, which
// works identically for app.py and compiled app.mpy. In the editor preview
// __name__ is "__live__" (no dot) and /live is already importable, so the
// shim is a no-op there.
export const SYS_PATH_SHIM = `# Make this app's own modules importable on the badge (its folder isn't on
# sys.path there; harmless in the editor preview).
import sys
if "." in __name__:
    _d = "/" + __name__.rsplit(".", 1)[0].replace(".", "/")
    if _d not in sys.path:
        sys.path.insert(0, _d)
`;

// Prepend the shim to an app.py that doesn't have one yet. Idempotent-ish:
// any source already inserting into sys.path is left alone.
export function ensureImportShim(appSource) {
  if (appSource.includes("sys.path")) return appSource;
  return SYS_PATH_SHIM + "\n" + appSource;
}

// A new C module: MicroPython's dynamic-runtime API, ready to compile. The
// mpy_init signature matches py/dynruntime.h in MicroPython v1.28 (the badge
// firmware pin) — older 0-arg examples found online will not build.
export function cModuleTemplate(name) {
  return `// native/${name}.c — write a function in C, call it from Python:
//
//     import ${name}
//     ${name}.add(20, 22)      # -> 42
//
// Adding a function is two steps: write it, then register it in mpy_init()
// at the bottom. The 'add' below is the worked example — copy it. Values
// cross the boundary as mp_obj_t; the mp_* helpers convert to and from C.
// You have ints (32-bit, like the badge), floats, str, bytes, buffers and
// exceptions — see the ? panel for the whole list.

#include "py/dynruntime.h"

// Step 1 — the function. Args arrive as mp_obj_t; unwrap to C, do the work,
// wrap the result back up.
static mp_obj_t ${name}_add(mp_obj_t a_obj, mp_obj_t b_obj) {
    mp_int_t a = mp_obj_get_int(a_obj);   // Python int -> C int
    mp_int_t b = mp_obj_get_int(b_obj);
    return mp_obj_new_int(a + b);         // C int -> Python int
}
// Make it callable from Python. The _2 is how many arguments it takes
// (there's _0, _1, _2, _3, and _VAR for a variable number).
static MP_DEFINE_CONST_FUN_OBJ_2(${name}_add_obj, ${name}_add);

// Step 2 — mpy_init() runs once, when Python imports the module. Keep the
// ENTRY/EXIT lines and the signature exactly as-is (that's the required
// frame). In between, add one line per function you want to expose:
//     mp_store_global(MP_QSTR_<python_name>, MP_OBJ_FROM_PTR(&<your_obj>));
mp_obj_t mpy_init(mp_obj_fun_bc_t *self, size_t n_args, size_t n_kw, mp_obj_t *args) {
    MP_DYNRUNTIME_INIT_ENTRY

    // exposes it as ${name}.add
    mp_store_global(MP_QSTR_add, MP_OBJ_FROM_PTR(&${name}_add_obj));

    MP_DYNRUNTIME_INIT_EXIT
}
`;
}

