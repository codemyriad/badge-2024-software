# Plan: edit installed badge apps from the live editor ("On the badge")

Status: proposal · Author: design note · Scope: `livecoding-web/web`

## Goal

Let a user open an app that is **installed on the physical badge**, edit it in the
live editor, and push the change back — over the same USB/WebSerial connection the
flash flow already uses. Turn the editor from "write code against the browser sim +
flash a hexpansion" into "also a lightweight IDE for the apps already on the badge".

## What the badge actually exposes (grounded in the firmware)

- The badge runs **MicroPython with a raw REPL over USB CDC serial**. There is no
  bespoke "app protocol" — everything below is plain filesystem access through a
  Python prompt.
- **Installed user apps live in `/apps/<name>/`** on internal flash (littlefs).
  Each folder holds `app.py` (imported as module `apps.<name>.app`, exporting
  `__app_export__`) and an optional `metadata.json` (`name`, `version`, …). The
  launcher enumerates them with `os.listdir("/apps")` + `load_info()` — see
  `modules/system/launcher/app.py:list_user_apps`.
- The app store installs into the same `/apps` tree
  (`modules/firmware_apps/app_store.py`).
- **We already speak this channel.** `livecoding-web/web/src/serial.js`
  (`ReplClient`) interrupts the scheduler, enters raw REPL, and `exec()`s arbitrary
  Python; `flash.js` + `badge-scripts.js` drive it to scan/write hexpansion EEPROMs.
  Reading/writing `/apps/*` is strictly simpler than the EEPROM path (no I2C probe,
  no partition header, no littlefs mkfs — just file I/O on an already-mounted FS).

So all three primitives are available today via the REPL:
- **list** → `os.listdir("/apps")` + read each `metadata.json`
- **read** → `open("/apps/<name>/app.py").read()`
- **write** → `open("/apps/<name>/app.py", "w").write(src)`

### The honest constraint: pull/edit/push, not "live as you type"

The editor's redraw-as-you-type loop is powered by the **in-browser simulator**
(Pyodide + real firmware + `ctx.wasm`), not the physical badge. Over serial:

- Getting the REPL requires `ReplClient.interrupt()`, which **stops the badge's
  scheduler** — the running app UI freezes for the duration of the session. You
  can't hold the REPL open and keep the badge running normally.
- The REPL is request/response and the badge runs one app at a time.

Therefore the realistic model is **connect → pull → edit (live, in the sim) →
push → reset**, the same session shape as flashing. "Continuously mirror keystrokes
onto the physical screen" is out of scope (and not worth the complexity). The sim
stays the fast feedback loop; the badge is the source/target of record.

### Reload semantics (why a write isn't enough)

The launcher caches instantiated apps in `self._apps[app_id]` and MicroPython caches
modules in `sys.modules`, so overwriting `app.py` does **not** hot-swap a running or
already-imported app. To make a change take effect, in increasing order of force:

1. `RequestStopAppEvent` (clears the launcher cache entry) **+** `del sys.modules[…]`
   for `apps.<name>.app` (and any submodules), then relaunch. Fiddly; easy to miss a
   cached submodule.
2. **`machine.reset()`** — hard reset, exactly what `serial.js:rebootFirmware()`
   already does after flashing. Robust and simple; the badge reboots clean and the
   launcher re-imports from disk.

**Decision: use `machine.reset()` after a push** (v1). Offer the soft-reload path
later as an optimization if the reboot latency annoys people.

## Non-goals (v1)

- No live-on-hardware rendering / keystroke mirroring (see constraint above).
- No editing of **firmware/system** apps (`modules/system/*`, core apps). Scope
  strictly to `/apps/<name>`. Overwriting system code bricks the launcher.
- No editing `.mpy` apps as source (compiled bytecode — read-only; show as such).
- No creating brand-new on-badge apps from scratch (can come later; v1 edits
  existing ones and can "Save a copy to badge" from any editor buffer).
- No multi-file app editing beyond the app's single `app.py` (list other files
  read-only for context at most).

## Architecture

Reuse everything possible. One new browser module + a few REPL scripts + a drawer
section + a save target.

```
serial.js            (unchanged)  ReplClient: interrupt → raw REPL → exec()
badge-scripts.js     (+ scripts)  LIST_APPS_SCRIPT, buildReadAppScript, buildWriteAppScript
badge-fs.js          (NEW)        thin API over ReplClient: listApps/readApp/writeApp/reset
app.js / library.js  (+ UI)       "On the badge" drawer section + "Save to badge"
device.js            (reuse)      pill already reflects WebSerial presence
flash.js             (reuse)      port-open + Linux-perms error UX is shared
```

### New REPL scripts (`badge-scripts.js`)

All emit newline-delimited JSON parsed by the existing `jsonLineParser`, and stay
inside a `try/except` that reports `{ok:false, stage, error}` like the flash script.

**List** — one JSON blob:
```python
import os, json
APP_DIR = "/apps"
out = []
try:
    names = os.listdir(APP_DIR)
except OSError:
    names = []
for n in names:
    d = APP_DIR + "/" + n
    try:
        files = os.listdir(d)
    except OSError:
        continue
    has_py  = "app.py"  in files
    has_mpy = "app.mpy" in files
    meta = {}
    if "metadata.json" in files:
        try: meta = json.loads(open(d + "/metadata.json").read())
        except Exception: pass
    size = 0
    if has_py:
        try: size = os.stat(d + "/app.py")[6]
        except OSError: pass
    print(json.dumps({"name": n, "py": has_py, "mpy": has_mpy,
                      "size": size, "meta": meta}))
print(json.dumps({"done": True}))
```

**Read** — base64 so binary/whitespace/encoding can't corrupt the stream; JS decodes:
```python
import ubinascii
with open(PATH, "rb") as f:
    data = f.read()
print("<<<B64")
print(ubinascii.b2a_base64(data).decode())
print("B64>>>")
```
(Cap read at e.g. 64 KiB; refuse larger with a clear error. `.mpy`-only apps are
returned read-only with a "compiled, source not on device" note.)

**Write** — source embedded as a JSON string literal (valid Python), written then
read back and hash-checked before we trust it:
```python
import os, json, uhashlib, ubinascii
SRC = <JSON.stringify(source)>          # valid Python str literal
D = "/apps/" + NAME
try: os.mkdir("/apps")
except OSError: pass
try: os.mkdir(D)
except OSError: pass
b = SRC.encode()
with open(D + "/app.py", "w") as f:
    f.write(SRC)
rb = open(D + "/app.py", "rb").read()
ok = rb == b
print(json.dumps({"stage": "write", "ok": ok, "bytes": len(b)}))
```
Then, on success, call `ReplClient.rebootFirmware()` (existing) to relaunch clean.

> Size/space guard before writing: `os.statvfs("/")` → free bytes; refuse if the app
> would not fit (mirror `EEPROM_BUDGET`/over-budget UX from `library.js`, but against
> real free space read live). Internal flash is small and shared with everything.

### New module: `badge-fs.js`

```js
export function initBadgeFs({ mock }) { /* createMockPort() when mock */ }
// returns:
//   connect()            open a ReplClient session (interrupt + enterRaw)
//   listApps()           -> [{name, py, mpy, size, meta}]
//   readApp(name)        -> {source, editable, path}      (base64-decoded)
//   writeApp(name, src)  -> {ok, bytes}  then reset()
//   disconnect({reboot}) close (reboot on the way out, like flash cleanup)
```
Owns exactly one live `ReplClient` at a time. Shares the connect/port-permission
error surface with `flash.js` (factor the Linux-udev help panel out of `flash.js`
into a shared helper so both dialogs use it).

### UI (drawer + toolbar)

- **Drawer gets a third section, "On the badge"**, below "My programs" and above
  "Samples" (or as its own collapsed disclosure, symmetric with Samples). It is
  **empty until you connect** — a single row "⟳ Read apps from badge" that runs
  `listApps()`. When WebSerial is absent (`device.js`), show the same
  "needs Chrome/Edge" note the pill uses.
- Each on-badge app renders as a `DemoCard`-style row: name, `metadata.version`,
  size, a "on badge" tag. `.mpy`-only apps show a lock/read-only marker.
- **Picking a row** pulls `readApp(name)` into the editor as a distinct ref kind
  (see below). The title shows e.g. `snake · on badge`. Editable apps behave like a
  snippet; read-only (`.mpy`) apps open view-only.
- **Save target.** For a badge-backed buffer, the primary action becomes
  **"Save to badge"** (writes `/apps/<name>/app.py` + reset). Keep "save as program"
  (local) available in the `⋯` menu so you can fork a badge app into a local program.
- Reuse the flash progress/error dialog shell for the push (writing… → reset… →
  done, or the shared port-permission error panel).

### Ref model (`library.js`)

Add a ref kind alongside `demo | snippet | new | shared`:

```
badge   { kind: "badge", name }   // an app living in /apps/<name> on the device
```
- `refKey` → `badge:<name>`, `refHash` → `#b/<name>` (so a badge app is linkable /
  restorable; on load, opening `#b/<name>` prompts to connect + pull).
- Drafts still autosave locally under `badge:<name>` — you never lose edits if the
  cable pops. Baseline = the source last read from (or written to) the device.
- Previews: capture works as today (the sim renders it); cache under `badge:<name>`.

## Flows

**Read apps from badge**
1. User opens drawer → "On the badge" → "Read apps from badge".
2. `badge-fs.connect()` (interrupt + raw REPL). Pill/section shows "reading…".
3. `listApps()` → render rows. `disconnect({reboot:true})` (badge resumes) OR keep
   the session open only while the drawer stays in "badge" mode — **decide** (see
   open questions). Simplest v1: connect, list, **disconnect+reboot** immediately;
   reconnect on demand for read/write. One session per action = no held-open REPL.

**Pull one app into the editor**
1. Click a badge row → connect → `readApp(name)` → decode → `replaceDoc` → set ref
   `{kind:"badge", name}` → `disconnect({reboot:true})`.
2. Edit live against the sim exactly as today.

**Push edits to the badge**
1. "Save to badge" → space check → connect → `writeApp(name, src)` (write +
   readback hash) → `rebootFirmware()` → done.
2. On any failure, shared error panel; badge is rebooted best-effort (never left
   with the scheduler stopped).

## Safety / correctness

- **Whitelist the path.** Only ever touch `/apps/<name>/app.py`; validate `name`
  against `^[A-Za-z0-9_\-]+$` on both JS and Python sides. Never write outside
  `/apps`. Never offer system/core apps for editing.
- **Readback verify** every write (hash/byte compare) before claiming success —
  same discipline as the EEPROM flow.
- **Always reboot on exit**, even on error (`cleanup({reboot:true})` pattern), so a
  half-finished session never leaves the badge with a stopped scheduler.
- **Draft safety.** Autosave badge edits to `localStorage` under `badge:<name>`
  so an unplug mid-edit loses nothing.
- **`.mpy` honesty.** If only `app.mpy` exists, open read-only and say why; do not
  pretend to round-trip bytecode.
- **Space.** Refuse writes that don't fit live free space; surface the number.

## Testing

- Extend `mockserial.js` to fake a `/apps` tree: respond to the list script with a
  couple of app rows, serve a read for a known app, accept a write + readback. Then
  the whole flow is exercisable headless under `?mockserial=1` (as flashing is).
- Headless QA (gstack `browse`): connect (mock) → list → pull an app → edit → save
  to badge → assert the mock received the expected `/apps/<name>/app.py` bytes.
- Keep the real-hardware path behind the same manual smoke test as flashing.

## Phasing

1. **Read-only browse** (lowest risk, immediately useful): `badge-fs.js` +
   `LIST_APPS_SCRIPT` + read; "On the badge" drawer section; pull into a read-only
   editor buffer + "fork to a local program". Ships the connect/list/read plumbing.
2. **Write-back**: `buildWriteAppScript` + space guard + readback verify +
   "Save to badge" + reset. Mock write path + QA.
3. **Polish**: `#b/<name>` deep links, soft-reload (skip full reset) as an
   optimization, "create new app on badge" from any buffer, list an app's extra
   files read-only.

## Open questions (decide before building phase 1)

- **Session lifetime:** connect-per-action (simple, more reboots) vs. hold one REPL
  session open while the user is in "badge mode" (fewer reboots, but the badge UI
  stays frozen and we must manage the held connection carefully). Leaning
  connect-per-action for v1.
- **Reset cost:** is a full `machine.reset()` per push acceptable UX, or do we need
  the soft-reload (`del sys.modules` + stop/start) in v1? Leaning full reset v1.
- **Metadata edits:** editing `metadata.json` (name/version) — v1 leaves it alone;
  worth a small form later.
- **Foreground app:** should "Save to badge" optionally relaunch straight into the
  edited app after reset (vs. landing on the launcher)? Nice-to-have.
