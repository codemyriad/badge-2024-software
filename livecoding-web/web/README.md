# Tildagon live badge editor

A live code editor for the badge: your MicroPython running in a web page next
to its source, redrawing as you type — no run button, no reload, no install.
Break the code and the badge keeps running the last working version while the
error is pinned to the offending line. The sixteen demos in the parent folder
are just starting points — open one, or start blank.

Projects can be **multi-file**, including **C native modules**: `＋ → C
module` in the file tab bar creates `native/<name>.c` (compiled to a
`<name>.mpy` the badge imports at runtime — no firmware reflash) plus a
plain-Python simulator fallback the preview runs. User guide:
[`c-modules.md`](c-modules.md) · pipeline/architecture:
[`../NATIVE-MODULES.md`](../NATIVE-MODULES.md) · build service:
[`../native-build/README.md`](../native-build/README.md).

Direct-manipulation editing: **drag** any number literal to change it, or
**double-click** it (**tap** on a touchscreen) for a slider; **tap** a colour
swatch for a picker, **tap** a `#:` pick-one choice to swap it live, **tap** a
`FLAG = True/False`. A `# MIN<n<MAX` comment on a line sets that number's slider
range and clamps its drag (with several numbers on a line, `a`/`b`/`c`/… pick
them by position). Pause badge time and edits re-render the frozen frame.

You land straight in the editor + emulator, with your last program loaded.
Every page is one program: `/#tixy`, `/#ledring`, … The **▤ Programs** button
in the top bar opens a slide-in **drawer** listing your own saved programs
under **My programs**, with the fifteen bundled demos demoted to a collapsed
**Samples** disclosure at the bottom. Each is a card with a thumbnail drawn as
the **round badge screen**. Demo thumbnails are **bundled**: emulator-captured
frames committed as `../<name>/preview.png` and shipped by `build.sh`. **Your
programs** (snippets and edited demos) are captured live in the browser — a
frame ~3 s after the script starts, cached in `localStorage` and regenerated
when the code changes; a background worker quietly fills in programs you
haven't run yet. Cards carry quick actions — ⚡ flash, ⧉ duplicate, ✕ delete —
and a search box filters both sections. A **device-status pill** in the top bar
shows whether a badge is reachable over WebSerial, and the amber **Flash to
badge** button (the primary action) writes the current program to a
hexpansion. The `?` button explains the interaction model in an info window.

To regenerate the bundled demo previews after changing a demo (browser
console on the playground, then save each entry of the returned map over
`../<id>/preview.png` and rebuild):

```js
await playground.previews.renderPreviewPack(playground.library.demoSources())
```

## Keep your own snippets

The demos are bundled starting points. The moment you edit one, it becomes
your own local program (stored in `localStorage`); from there **duplicate**
variants, **rename**, **revert**. Unsaved edits autosave
as a draft keyed to what you were editing, so closing the tab never loses
work. `＋ new` starts from a small template. The `⋯` menu **downloads a
`.py`**, duplicates or deletes the open snippet, and **backs up all your
snippets** as a zip of `.py` files (plus a `snippets.json` manifest, so a
future import can restore them losslessly). Share links (`#gz/…` URLs, the
whole program deflate-packed into the URL) still resolve.

The byte counter next to the name shows the size after comments are stripped,
against the ~6.5 KB a hexpansion EEPROM holds — it turns amber, then red, as
you approach the limit.

## Flash it to a hexpansion

`⚡ flash…` writes the current program to a
[Protogon](https://github.com/codemyriad/protogon) (or any writable hexpansion
EEPROM) over USB, straight from the browser — no `mpremote`, no toolchain. It
speaks the MicroPython raw-REPL protocol over
[WebSerial](https://developer.mozilla.org/en-US/docs/Web/API/Web_Serial_API)
(Chrome/Edge on a computer), scans all six ports, and shows which EEPROMs are
writable (a write-protected chip ACKs and silently drops writes, so it probes
by writing and reading back). Pick a port, pick `app.py` (source, comments
stripped) or `app.mpy` (compiled to bytecode in the browser, roughly half the
size), and it flashes with a live progress log, then reboots the badge so your
app mounts and runs.

Needs badge firmware **v1.12.0+** — older firmware can't read the Zetta EEPROM
and wedges the slot on insert; the dialog warns if it sees an older version.
`?mockserial=1` runs the whole flow against a fake badge for testing.

## Run it

```sh
./build.sh          # needs bash, curl, tar, python3, node/npm >= 20, sha256sum
python3 serve.py    # http://localhost:8343/
```

`build.sh` produces `dist/`, a fully static site (~15 MB, ~7 MB over the
wire) with no runtime dependency on any CDN. Any static host works; no
special headers are required (COOP/COEP are nice-to-have, see `serve.py`).

## Deploy it

Production deployments are deliberately guarded and must come from a clean
local `main` that is exactly synchronized with the Code Myriad fork's remote
`main`. Configure that tracking relationship once if needed:

```sh
git branch --set-upstream-to=<fork-remote>/main main
```

The deployment host needs an rclone remote named `protogon` for the Bunny
storage zone and an account API key in `BUNNY_API_KEY`. Preview or perform the
deployment with:

```sh
./deploy.sh --dry-run
./deploy.sh
```

The script fetches only to verify the remote tip; it never pulls or changes
source. It builds, runs the test suite, uploads and byte-checks an immutable
`builds/<build-id>/` asset directory, then promotes `build-info.json`,
`index.html` and `sw.js`, purges BunnyCDN, and verifies every public object.
Previous build directories deliberately remain valid for already-cached entry
points. Fix and push `main`, then rerun the script if any guard fails; do not
bypass the checks. Bunny must retain its editor HTML/build-info edge rule with
zero edge and browser cache time so returning browsers revalidate the entry
point; versioned assets can retain the long cache policy.

**Service worker promotion (PWA).** `build.sh` emits `dist/sw.js` with an
empty `ASSET_PREFIX` (the flat local layout). A deploy must promote it to the
target root next to `index.html` after rewriting exactly one line —
`const ASSET_PREFIX = ""` → `const ASSET_PREFIX = "builds/<build-id>/"` — so
the scope-relative precache list resolves into the immutable namespace. The
whole-zone purge each deploy keeps the edge copy fresh (browsers bypass HTTP
cache for the worker script itself). The editor then works fully offline
after one visit (the ~15 MB C toolchain is cached on first build, or
explicitly from the ? dialog) and announces new deploys with a reload bar —
no cache-clearing rituals, ever.

## What's actually running

This is not a reimplementation of the badge — it is the **official EMF
Tildagon firmware and simulator running in the browser**:

- **`ctx.wasm`** — the badge's real C renderer (the exact WebAssembly build
  shipped in `badge-2024-software/sim`), instantiated natively by the browser
  with a ~40-line WASI shim. Same fonts, same antialiasing, same colours as
  the desktop sim.
- **Firmware Python** — `system.scheduler`, `system.eventbus`, `app.App`,
  `events.input` … imported unmodified from the pinned firmware tree and run
  under [Pyodide](https://pyodide.org) (CPython in WebAssembly).
- **Sim fakes** — the official `sim/fakes` shadow modules, with a few files
  replaced for the browser (`overlay/`): `ctx.py` (wasmtime → native
  WebAssembly via the `chost` JS bridge), `_sim.py` (pygame window → canvas +
  DOM), `time.py` (wall clock → a host-controlled virtual clock, which is
  what makes pause/step/speed work), plus a tiny `pygame.py` stub for the
  fakes that import it and a `requests.py` placeholder for firmware modules
  whose network code is unavailable in the browser.

Everything runs in a Web Worker, so a runaway edit (`while True:`) can never
freeze the editor — a watchdog reboots the badge with the last good code.

### Emulate slow speed

A desktop runs this stack orders of magnitude faster than the badge's 240 MHz
ESP32-S3, so an unthrottled emulator can't answer "will this be smooth on
hardware?". **Emulate slow speed** (on by default and persisted, beside the
time multiplier) makes the emulator run at the *estimated speed of a real
badge*: `boot.py` patches
`app.App.run` with a copy that measures where each frame's time actually
went — Python in `update()`, Python in `draw()`, wasm in the ctx render —
scales each by how much slower the badge is at that kind of work, and sleeps
the difference (`paceWait` in `src/sim-worker.js`). Heavy code drags the
frame rate down exactly as it would on hardware, and the fps stat becomes an
estimate of hardware fps (shown as `≈N fps`). Delta-based animations keep
their true wall-clock speed either way; badge time stays real time.

The model is `T ≈ update·pySlow + max(0.05, draw·pySlow + render·ctxSlow +
displayMs)` — the `0.05` is the firmware loop's own `render_update` sleep,
which overlaps the render on hardware too. The three constants in
`sim-worker.js` are **provisional calibration knobs, not measurements**. To
calibrate against a real badge: run a demo on hardware, note its fps (the
firmware's `display.get_fps()`, or count visually), compare with the `≈` fps
here, and adjust live from the console without rebuilding:

```js
playground.send({ type: "pace", pySlow: 45, ctxSlow: 12, displayMs: 15 });
```

`pySlow` dominates update-heavy demos (`cellular`, `plasma`), `ctxSlow`
render-heavy ones (many fills/strokes, e.g. `moire`), `displayMs` is the
fixed per-frame cost of pushing pixels to the panel. Fit `pySlow` first on a
Python-bound demo, then `ctxSlow` on a draw-bound one, then bake the values
into `sim-worker.js`.

### Background tabs cost (almost) nothing

Browsers throttle hidden-page timers but **not** dedicated workers, so the
badge used to keep rendering at full rate in a forgotten tab. Now the page
reports visibility to the worker, which suspends the whole badge OS while
hidden: every Python wakeup is scheduled through the worker's `setTimeout`
(Pyodide's WebLoop), so a suspended worker simply parks new timer callbacks
in a queue — the badge quiesces within a frame, badge time freezes, and on
return the queue is flushed and the program resumes exactly where it
stopped. The watchdog's pings are answered throughout (`onmessage` never
sleeps), so a hidden tab is never mistaken for a wedged one. The thumbnail
pre-gen worker parks between items the same way.

The live-editing loop: each keystroke (debounced ~200 ms, ~33 ms while
scrubbing a number) re-executes the source, instantiates the app class,
migrates simple scalar state (`t`, `mode`, `speed`, …) from the running
instance so the animation never restarts, probes one hidden update+draw
frame to reject broken code before it can take the screen, then swaps the
instance through the firmware's own `RequestStopAppEvent` /
`RequestStartAppEvent`. An app can override the state heuristic by defining
`__live_state__ = ("t", "speed")` — listing exactly which scalars to carry, so
a value the user just picked (a formula, a palette) is deliberately left out
and takes effect immediately.

## Layout

| Path | What |
|---|---|
| `build.sh` | assemble `dist/` (downloads pyodide + firmware + mpy-cross, pinned) |
| `deploy.sh` | guarded production build, upload, purge and end-to-end verification |
| `dist/build-info.json` | generated commit, dependency and build provenance |
| `serve.py` | dev server with the right mime types + isolation headers |
| `boot.py` | Pyodide-side bootstrap: sys.path, crash hook, scheduler boot, hot-swap |
| `overlay/` | browser replacements and unavailable-platform stubs (see above) |
| `src/sim-worker.js` | the worker: WASI shim, Pyodide boot, `chost` bridge |
| `src/app.js` | the page: programs drawer + info chrome, badge, transport, watchdog |
| `src/editor.js` | CodeMirror 6: scrub, colour swatch, pick-one, bool toggle, error pinning |
| `src/source.js` | pure source hashing/slimming/size helpers shared by UI + flasher |
| `src/store.js` | snippet + draft storage, JSON export, legacy share-link decode |
| `src/library.js` | the drawer cards + program toolbar, hash routing, size gauge |
| `src/previews.js` | thumbnails: bundled demo art, live capture cache, pre-gen |
| `src/flash.js` | the `⚡ Flash to badge` dialog: connect → scan → pick → flash |
| `src/device.js` | the top-bar device-status pill (WebSerial presence) |
| `src/serial.js` | WebSerial MicroPython raw-REPL client (mpremote, in the page) |
| `src/badge-scripts.js` | the Python run on the badge to scan + flash EEPROMs |
| `src/mpy.js` | `.py → .mpy` via the bundled mpy-cross wasm |
| `src/mockserial.js` | fake badge for `?mockserial=1` (headless flash QA) |
| `src/zipfile.js` | dependency-free ZIP writer for snippet backups |
| `src/float.js` | mobile picture-in-picture badge (draggable, expandable) |

Real-hardware edge cases and recovery notes live in
[`hardware-notes.md`](hardware-notes.md); the build ships that file alongside
the editor for field debugging.

Pinned versions: pyodide `314.0.2`, `badge-2024-software`
`66ebec007c625a486adfd2855f3563b5c9d8a726`, `@pybricks/mpy-cross-v6` `2.0.0`
(emits pure-bytecode `.mpy` v6), CodeMirror packages in `package.json`.

## Credits

The firmware, simulator, `ctx.wasm` and the badge artwork
(`sim/background.png`) are from
[emfcamp/badge-2024-software](https://github.com/emfcamp/badge-2024-software)
(MIT, © Electromagnetic Field — license ships in `dist/`). The simulator
lineage goes back to the flow3r badge team. The interaction ideas — live
scrubbing, never-stop execution, edit-the-frozen-frame — are borrowed with
admiration from Bret Victor's
[Learnable Programming](https://worrydream.com/LearnableProgramming/).
