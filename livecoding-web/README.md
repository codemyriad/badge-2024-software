# Tildagon live badge editor

A live code editor for the EMF Tildagon badge, in your browser. Write
MicroPython and the badge redraws **as you type** — drag any number to change
it, tap a colour for a picker, no run button, no reload. Break the code and the
badge keeps running the last good version while the error pins to your line.

It isn't a mock-up. It's the **unmodified badge firmware** — scheduler, event
bus, `ctx` renderer — running under Pyodide with the real `ctx.wasm`, so what
you see is what the badge does. When an edit is yours, **⚡ flash it straight to
a badge** over USB, no toolchain. Zero CDN; the whole thing is one static folder.

**The editor lives in [`web/`](web/) — start there → [`web/README.md`](web/README.md).**
Live: <https://protogon.codemyriad.io/editor/>

## The programs you edit

The editor opens with sixteen small badge apps as starting points — take one,
drag its numbers until it feels like yours, rename it, show someone. Each is a
plain, unmodified badge app (`<name>/app.py`, a `class … (app.App)` with
`__app_export__`); nothing in the file is editor-specific — the editor just
reads the source. Where one builds on prior art its header says so
("Credits:" / "See also:").

<details>
<summary>Browse the sixteen — host-sim renders (logic + composition, not real badge colour/timing); ⬤ = also drives the ring LEDs</summary>

<table>
<tr>
<td align="center"><img src="tixy/tixy.gif" width="200"><br><b>1 · <code>tixy</code></b> — Tixy dot field<br><sub>one formula → 16×16 dot field</sub><br><sub>LEFT/RIGHT formula · UP/DOWN speed</sub><br><sub>after <a href="https://tixy.land">tixy.land</a></sub></td>
<td align="center"><img src="moire/moire.gif" width="200"><br><b>2 · <code>moire</code></b> — Moiré rings<br><sub>two drifting ring families interfere</sub><br><sub>LEFT/RIGHT circles↔polygons</sub><br><sub>after <a href="https://en.wikipedia.org/wiki/Moir%C3%A9_pattern">moiré pattern</a></sub></td>
<td align="center"><img src="qix/qix.gif" width="200"><br><b>3 · <code>qix</code></b> — Qix tracer ⬤<br><sub>bouncing points, fading trail</sub><br><sub>LEFT/RIGHT palette · CONFIRM point count</sub><br><sub>after <a href="https://en.wikipedia.org/wiki/Qix">Qix (1981)</a></sub></td>
</tr>
<tr>
<td align="center"><img src="starfield/starfield.gif" width="200"><br><b>4 · <code>starfield</code></b> — Tilt-steered starfield ⬤<br><sub>tilt steers the drift</sub><br><sub>tilt (WASD in sim) · UP/DOWN warp</sub><br><sub>maths: <a href="https://en.wikipedia.org/wiki/3D_projection#Perspective_projection">perspective projection</a></sub></td>
<td align="center"><img src="tunnel/tunnel.gif" width="200"><br><b>5 · <code>tunnel</code></b> — Polar tunnel<br><sub>concentric rings breathe</sub><br><sub>RIGHT colour scheme</sub><br><sub>maths: <a href="https://en.wikipedia.org/wiki/Parallax">parallax</a></sub></td>
<td align="center"><img src="kaleidoscope/kaleidoscope.gif" width="200"><br><b>6 · <code>kaleidoscope</code></b> — Pocket kaleidoscope ⬤<br><sub>one wedge stamped N-fold</sub><br><sub>LEFT/RIGHT symmetry · CONFIRM reroll</sub><br><sub>after <a href="https://en.wikipedia.org/wiki/Kaleidoscope">kaleidoscope</a></sub></td>
</tr>
<tr>
<td align="center"><img src="hopalong/hopalong.gif" width="200"><br><b>7 · <code>hopalong</code></b> — Hopalong attractor<br><sub>strange-attractor cloud</sub><br><sub>LEFT/RIGHT preset</sub><br><sub>after <a href="https://en.wikibooks.org/wiki/Fractals/Hopalong">Hopalong attractor</a></sub></td>
<td align="center"><img src="matrixrain/matrixrain.gif" width="200"><br><b>8 · <code>matrixrain</code></b> — Digital rain<br><sub>glyph columns, round-cropped</sub><br><sub>LEFT/RIGHT colour</sub><br><sub>after <a href="https://en.wikipedia.org/wiki/Matrix_digital_rain">digital rain</a></sub></td>
<td align="center"><img src="plasma/plasma.gif" width="200"><br><b>9 · <code>plasma</code></b> — Plasma tiles<br><sub>16×16 sum-of-sines plasma</sub><br><sub>LEFT/RIGHT palette</sub><br><sub>after <a href="https://en.wikipedia.org/wiki/Plasma_effect">plasma effect</a></sub></td>
</tr>
<tr>
<td align="center"><img src="ledring/ledring.gif" width="200"><br><b>10 · <code>ledring</code></b> — Two rings, one clock ⬤<br><sub>screen + ring LEDs share one phase</sub><br><sub>LEFT/RIGHT pattern</sub></td>
<td align="center"><img src="pipes/pipes.gif" width="200"><br><b>11 · <code>pipes</code></b> — Growing pipes ⬤<br><sub>orthogonal pipe runs on a grid</sub><br><sub>LEFT/RIGHT palette · UP/DOWN speed · CONFIRM clear</sub><br><sub>after <a href="https://devblogs.microsoft.com/oldnewthing/20240611-00/?p=109881">3D Pipes</a></sub></td>
<td align="center"><img src="cellular/cellular.gif" width="200"><br><b>12 · <code>cellular</code></b> — Cellular playground<br><sub>Life / Brian's Brain / cyclic</sub><br><sub>LEFT/RIGHT rule · CONFIRM reseed</sub><br><sub>after <a href="https://en.wikipedia.org/wiki/Conway%27s_Game_of_Life">Game of Life</a></sub></td>
</tr>
<tr>
<td align="center"><img src="ribbons/ribbons.gif" width="200"><br><b>13 · <code>ribbons</code></b> — Drifting ribbons<br><sub>braided spline ribbons</sub><br><sub>LEFT/RIGHT ribbon count</sub></td>
<td align="center"><img src="metaballs/metaballs.gif" width="200"><br><b>14 · <code>metaballs</code></b> — Orbiting metaballs<br><sub>orbiting translucent blobs</sub><br><sub>LEFT/RIGHT blob count</sub><br><sub>after <a href="https://en.wikipedia.org/wiki/Metaballs">metaballs</a></sub></td>
<td align="center"><img src="timescope/timescope.gif" width="200"><br><b>15 · <code>timescope</code></b> — Multiplication circle ⬤<br><sub>times-table chords fold into cardioids</sub><br><sub>LEFT/RIGHT table · UP/DOWN speed · CONFIRM pins</sub><br><sub>after <a href="https://en.wikipedia.org/wiki/Cardioid#Cardioid_as_envelope_of_a_pencil_of_lines">multiplication circles</a></sub></td>
</tr>
</table>

**16 · `fastcode`** — part of the app is **written in C**: `native/fastcode.c`
compiles (in your browser) to a MicroPython dynamic native module the badge
imports at runtime — no firmware rebuild, no reflashing. The preview runs a
plain-Python fallback with the same API. See
[`web/c-modules.md`](web/c-modules.md).
</details>

## Writing programs the editor understands

The editor reads a few zero-cost conventions if you write the code a certain
way. They are all plain Python — a badge or the host sim ignores them:

- **Tweak numbers / swatch**: any plain int/float literal is drag-to-change
  (double-click, or tap on a touchscreen, for a slider), and any three
  `0.0–1.0` literals that form an `(r, g, b)` tuple or `ctx.rgb(...)` arguments
  get a tap-to-open colour picker (those numbers stay with the picker — no
  slider). So hoist the fun knobs into the `# --- tweak me ---` block as bare
  literals and express colours as `(r, g, b)` constants, not computed/HSV
  expressions.
- **Slider ranges** (`# MIN<n<MAX`): a note like
  `GRID = 16  # dots per side; 4<n<24` sets that number's slider bounds. One
  number per line uses `n`; with several on a line, letters map left-to-right
  (`C = (2.2, 3.3)  # two channels; 1<a<5 3<b<10`). The
  bounds live in the comment, so a badge ignores them. `tixy` and `tunnel`
  annotate their whole tweak block this way.
- **Pick-one groups** (`#: label`): a run of adjacent same-indent lines each
  ending in a `#: name` marker becomes a clickable radio group — exactly the
  uncommented one runs, the rest are commented out, and clicking swaps live.
  Great for "choose a formula / palette / rule". `tixy` and `tunnel` show it:
  ```python
  LIVE = waves      #: waves
  # LIVE = spin     #: spin
  # LIVE = ripple   #: ripple
  ```
- **`__live_state__`**: on an edit the editor carries scalar state
  (`t`, `speed`, …) into the new instance so the animation never restarts. Set
  `__live_state__ = ("t",)` on the class to list exactly what to carry — leave
  the picked value *out* so clicking a new choice takes effect immediately
  (both `tixy` and `tunnel` do this).

## Run a program without the editor

Each `app.py` is a normal badge app, so a program also runs away from the browser:

- **Host simulator** — `sim/` is pure standard library, no badge, no deps.
  `python3 livecoding-web/sim/run.py --list` names them;
  `python3 livecoding-web/sim/run.py tixy --gif` renders one to
  `tixy/tixy.gif`. It fakes the runtime and writes PPM frames (`ffmpeg` turns
  them into the GIF) — logic + composition only, not real colour/timing. Flags:
  `--frames N`, `--warmup N` (bump for hopalong/pipes/cellular), `--every N`,
  `--press "30:RIGHT,60:CONFIRM"`, `--no-round`.
- **Official SDL2 emulator** — these demos ship inside this badge-2024-software
  checkout, so its emulator is already at the repo's `sim/`. From the repo root,
  `python3 livecoding-web/sim/install_to_official_sim.py .` writes each demo to
  `sim/apps/<Name>/`; then `cd sim && cp config.py.default config.py && pipenv
  install && pipenv run python run.py`. Re-run the install after editing a demo.
- **A real badge** — drop a folder over `mpremote`, publish through the app
  store, or ship one on a hexpansion EEPROM (that's the day job of
  [Protogon](https://github.com/codemyriad/protogon), where these demos came
  from). The demos only use documented APIs and clean up after themselves (the
  LED demos hand the ring back to the system pattern service on exit).

<details>
<summary>SDL2 emulator — controls &amp; prereqs</summary>

Boot straight into one demo with `<Folder>.<Class>` (both the Capitalised
name), e.g. `pipenv run python run.py Tixy.Tixy`. With `config.py` copied:
`1`=UP `2`=RIGHT `3`=CONFIRM `8`=DOWN `9`=LEFT `0`=CANCEL (or click the button
dots); **W/A/S/D** tilt the accelerometer; the ring LEDs render around the
screen. The sim pins **Python 3.10** and needs **pipenv** + **SDL2**
(`pip install --user pipenv`; on Linux the pygame wheel usually bundles SDL2,
else `sudo apt install libsdl2-2.0-0 libsdl2-image-2.0-0 libsdl2-mixer-2.0-0
libsdl2-ttf-2.0-0`).
</details>

## Porting notes (verified against emfcamp/badge-2024-software)

The facts the demos — and anything you write in the editor — are built against:

- **Screen** is 240×240, **origin at the centre** (coords −120..+120), angles in
  radians. Clear each frame with `ctx.rgb(0,0,0).rectangle(-120,-120,240,240).fill()`.
- **`update(delta)`**: `delta` is **milliseconds**. Returning **`False` skips
  the redraw**; return `True`/`None` to draw. An app starts backgrounded — emit
  `RequestForegroundPushEvent(self)` once (guarded by a flag) to take the screen.
- **`ctx`** is uctx (a subset in the sim). Chainable draw/colour/transform calls
  return `self`; **properties** (`line_width`, `font_size`, `text_align`,
  `global_alpha`) are *assigned*, never read back. Pass colours as **0.0–1.0
  floats** (real uctx does not clamp). There is **no `rect` alias** — use
  `rectangle`. `scale(x, y)` needs both args.
- **LEDs** are 1-indexed `tildagonos.leds[1..12] = (r,g,b)` (0–255) then
  `.write()`. A system service owns the ring, so emit **`PatternDisable()`**
  before driving it and **`PatternEnable()`** when you leave (the `qix`/`starfield`/
  `ledring` demos do exactly this).
- **IMU**: `import imu; imu.acc_read()` → `(x,y,z)` m/s² (dummy in the sim,
  WASD-driven). Wrap reads in `try/except (AttributeError, OSError, Exception)`
  and fall back — some IMU functions exist only on hardware, others only in the
  sim (`starfield` shows the pattern).

## Layout

```
livecoding-web/
  web/                         the live editor (see web/README.md)
  sim/
    tildagon_sim.py            fake badge runtime + software ctx rasteriser
    run.py                     CLI: render a demo (or all) to frames/GIF
    install_to_official_sim.py drop the demos into the SDL2 emulator
  <name>/app.py                one standalone badge app per demo
  <name>/<name>.gif            a host-sim render of it
```
