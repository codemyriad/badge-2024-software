// flash.js — "put this program on a real hexpansion", from the browser.
//
// Flow: WebSerial connect -> interrupt the badge scheduler -> raw REPL ->
// scan all 6 hexpansion ports for EEPROMs (writability probed by actually
// flipping a byte: a write-protected ZD24C64A ACKs and silently ignores
// writes, so only read-back tells the truth) -> user picks a port + format
// (.py stripped, or .mpy compiled in-browser) -> flash script streams "!J"
// progress -> hard reset (machine.reset()) so the badge reboots clean and
// mounts + launches the new hexpansion from a known-good state.
//
// ?mockserial=1 swaps the real port for src/mockserial.js so all of this is
// testable in CI without hardware.

import { serialSupported, requestBadgePort, ReplClient } from "./serial.js";
import { SCAN_SCRIPT, buildFlashScript, jsonLineParser } from "./badge-scripts.js";
import { slimPython, EEPROM_BUDGET } from "./source.js";
import { createMockPort } from "./mockserial.js";
import { compileMpy } from "./mpy.js";
import { portOpenHelp } from "./port-help.js";
import { parseBundle, badgePyFiles, cModules, mainSource } from "./files.js";

const te = new TextEncoder();
const totalBytes = (files) => files.reduce((n, f) => n + f.payload.length, 0);

const $ = (sel) => document.querySelector(sel);
const esc = (s) =>
  String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

// vid/pid social contract (emfcamp/hexpansion-firmwares): 0xCAFE is the
// "open to everyone" vendor; a pid is a hexpansion *type*, and the launcher
// shows the friendly_name (not the pid) to humans. So every program flashed
// from the playground is the same "type" — a personal experiment — and shares
// ONE pid; the name you give it is what tells them apart. 0x7063 is currently
// unregistered, so the badge's "Update firmware" button can never pull a
// download over it. (If you build a real, distributable hexpansion, claim your
// own pid at github.com/emfcamp/hexpansion-firmwares and set it below.)
const DEFAULT_VID = 0xcafe;
const DEFAULT_PID = 0x7063;

// The badge firmware fix that lets our Zetta EEPROM be read without wedging
// the slot bus shipped in v1.12.0 (badge-2024-software PR #267).
const MIN_FIRMWARE = [1, 12, 0];

// "v1.12.3" -> [1,12,3]; returns null if unparseable.
function parseVersion(s) {
  const m = /v?(\d+)\.(\d+)\.(\d+)/.exec(String(s || ""));
  return m ? [+m[1], +m[2], +m[3]] : null;
}
function versionBelow(v, min) {
  for (let i = 0; i < 3; i++) {
    if (v[i] < min[i]) return true;
    if (v[i] > min[i]) return false;
  }
  return false;
}

export function initFlash({ getCode, getName, getNativeArtifacts = () => ({ needed: false, files: [] }) }) {
  const dialog = $("#flash-dialog");
  const mock = new URLSearchParams(location.search).has("mockserial");

  const state = {
    phase: "idle",
    client: null,
    interrupted: false, // we stopped the scheduler: owe the badge a reboot
    firmware: undefined, // reported version string, or null if unknown
    devices: [],
    pyFiles: [], // [{fname, payload}] — slimmed .py files of the project
    cMods: [], // C modules in the project
    nativeFiles: [], // [{fname, payload}] — compiled .mpy natives, when built
    cUnbuilt: false, // C modules present but not built: flashing is blocked
    mpy: null, // Uint8Array | null — app.py compiled to app.mpy
    mpyError: null,
    chosen: null,
    error: "",
    errorKind: "", // "" | "open" — "open" gets the port-access help panel
    rebooted: false,
    // The form lives in state, not the DOM: render() rebuilds the dialog's
    // innerHTML on every selection, so reading inputs back at flash time would
    // get the freshly-defaulted values, not what the user typed/picked.
    form: { name: "myapp", fmt: "py", vid: hex4(DEFAULT_VID), pid: hex4(DEFAULT_PID) },
    log: [],
  };

  // Every open dialog gets a generation. Async work from an older generation
  // may finish, but must never render into (or replace data in) a newer one.
  let generation = 0;
  let activeTask = null;
  let cleanupTail = Promise.resolve();

  // --- helpers -----------------------------------------------------------------

  const isCurrent = (token) => token === generation;

  function startOperation(work) {
    const task = work();
    activeTask = task;
    const clear = () => {
      if (activeTask === task) activeTask = null;
    };
    task.then(clear, clear);
    return task;
  }

  function setPhase(phase) {
    state.phase = phase;
    render();
  }

  function logLine(text, cls = "") {
    state.log.push({ text, cls });
    if (state.phase === "flashing" || state.phase === "scanning") render();
  }

  function disposeClient(client, { reboot = false, after = null } = {}) {
    const previous = cleanupTail;
    const task = (async () => {
      await previous;
      if (after) {
        try {
          await after;
        } catch {
          /* the operation's own error path will have recorded the failure */
        }
      }
      if (!client) return { rebooted: false };

      let rebooted = false;
      if (reboot) {
        try {
          await client.rebootFirmware();
          rebooted = true;
        } catch {
          /* best effort: closing the port is still mandatory */
        }
      }
      await client.close();
      return { rebooted };
    })();
    // Serialize disposals so a newly selected port cannot race an old port's
    // reboot/close sequence. Keep the tail fulfilled for subsequent cleanup.
    cleanupTail = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  function cleanup({ reboot = true, after = null } = {}) {
    const { client, interrupted } = state;
    state.client = null;
    state.interrupted = false;
    return disposeClient(client, { reboot: reboot && interrupted, after });
  }

  function appName() {
    return (
      (getName() || "myapp").replace(/[^\x20-\x7e]/g, "").trim().slice(0, 9) || "myapp"
    );
  }

  // --- connect + scan -----------------------------------------------------------

  async function connectAndScan(anyDevice, token) {
    if (!isCurrent(token)) return;
    try {
      setPhase("connecting");
      let port;
      if (mock) {
        port = createMockPort();
      } else {
        try {
          port = await requestBadgePort({ anyDevice });
        } catch {
          if (isCurrent(token)) setPhase("pickport"); // user dismissed the chooser
          return;
        }
      }
      // The chooser/open cannot be cancelled. If the dialog was closed or
      // reopened while either was pending, discard the result instead of
      // attaching it to the new dialog session.
      if (!isCurrent(token)) return;

      const client = new ReplClient(port);
      // Attach before awaiting open so dialog-close can also account for an
      // uncancellable SerialPort.open() that is still in progress.
      state.client = client;
      state.interrupted = false;
      try {
        await client.open();
      } catch (err) {
        // The device is in the chooser but open() failed — on Linux this is
        // almost always a port-permission problem (not a wedged badge), which
        // the generic "unplug/replug" message actively misdirects. Tag it so
        // the error panel can offer the real fix.
        if (state.client !== client) return; // close/reopen owns its cleanup
        state.client = null;
        await disposeClient(client);
        if (isCurrent(token)) await fail(err, "open", token);
        return;
      }
      if (!isCurrent(token)) {
        if (state.client === client) {
          state.client = null;
          await disposeClient(client);
        }
        return;
      }

      state.log = [];
      setPhase("scanning");
      logLine("stopping the badge scheduler…");
      // Sending the interrupt may already stop the scheduler even if the
      // response is lost, so conservatively owe the badge a reboot from here.
      state.interrupted = true;
      await client.interrupt();
      if (!isCurrent(token)) return;
      await client.enterRaw();
      if (!isCurrent(token)) return;
      logLine("scanning hexpansion ports 1–6…");

      state.devices = [];
      state.firmware = undefined;
      const parse = jsonLineParser((ev) => {
        if (!isCurrent(token)) return;
        if (ev.done) return;
        if ("fw" in ev) {
          state.firmware = ev.fw;
          const v = parseVersion(ev.fw);
          if (v && versionBelow(v, MIN_FIRMWARE)) {
            logLine(`badge firmware ${ev.fw} is too old (need v1.12.0+)`, "err");
          } else {
            logLine(`badge firmware ${ev.fw || "unknown"}`);
          }
        } else if (ev.error) logLine(`port ${ev.port}: ${ev.error}`, "err");
        else state.devices.push(ev);
      });
      const dec = new TextDecoder();
      await client.exec(SCAN_SCRIPT, {
        timeoutMs: 30000,
        onStdout: (bytes) => parse(dec.decode(bytes, { stream: true })),
      });
      if (isCurrent(token)) setPhase("pick");
    } catch (err) {
      // Closing the dialog detaches the client and arranges cleanup after this
      // command settles. Its expected fallout must not become the next
      // dialog's error screen.
      if (isCurrent(token)) await fail(err, "", token);
    }
  }

  // --- flash ---------------------------------------------------------------------

  // The exact file set a flash would write: slimmed .py files (app.py swapped
  // for the compiled app.mpy when that format is chosen) plus the compiled
  // native .mpy modules.
  function flashFiles(useMpy) {
    const py = useMpy
      ? [
          { fname: "app.mpy", payload: state.mpy },
          ...state.pyFiles.filter((f) => f.fname !== "app.py"),
        ]
      : state.pyFiles;
    return [...py, ...state.nativeFiles];
  }

  async function flash(token) {
    if (!isCurrent(token) || state.phase !== "pick") return;
    const dev = state.devices.find((d) => d.port === state.chosen);
    const client = state.client;
    if (!dev || !client || state.cMods.length) return;
    const useMpy = state.form.fmt === "mpy" && state.mpy;
    const files = flashFiles(useMpy);
    const vid = parseHex(state.form.vid, DEFAULT_VID);
    const pid = parseHex(state.form.pid, DEFAULT_PID);
    const name = state.form.name.replace(/[^\x20-\x7e]/g, "").slice(0, 9) || "myapp";

    state.log = [];
    state.rebooted = false;
    setPhase("flashing");
    logLine(
      `flashing ${totalBytes(files)} bytes (` +
        files.map((f) => f.fname).join(", ") +
        `) to port ${dev.port}…`
    );

    try {
      const script = buildFlashScript({
        port: dev.port,
        name,
        vid,
        pid,
        files,
      });
      let failed = null;
      const stages = {
        detect: "EEPROM answered",
        compile: "code compiles on the badge",
        header: "hexpansion header written + verified",
        format: "littlefs formatted",
        write: "app written + read back byte-for-byte",
      };
      const parse = jsonLineParser((ev) => {
        if (!isCurrent(token)) return;
        if (ev.ok === false) {
          failed = ev;
          logLine(`✗ ${ev.stage}: ${ev.error}`, "err");
        } else if (ev.stage === "done") {
          logLine("✓ done");
        } else if (ev.stage === "file") {
          logLine(`✓ ${ev.fname} (${ev.bytes} bytes)`);
        } else if (stages[ev.stage]) {
          let extra = "";
          if (ev.stage === "format") extra = ` (${ev.free} bytes free)`;
          if (ev.stage === "write") extra = ` (${ev.bytes} bytes, ${ev.files} file${ev.files === 1 ? "" : "s"})`;
          logLine(`✓ ${stages[ev.stage]}${extra}`);
        }
      });
      const dec = new TextDecoder();
      await client.exec(script, {
        timeoutMs: 60000,
        onStdout: (bytes) => parse(dec.decode(bytes, { stream: true })),
      });
      if (!isCurrent(token)) return;
      if (failed) {
        const result = await cleanup({ reboot: true });
        if (!isCurrent(token)) return;
        state.rebooted = result.rebooted;
        setPhase("flashfail");
        return;
      }
      logLine("rebooting the badge…");
      render();
      const result = await cleanup({ reboot: true });
      if (isCurrent(token)) {
        state.rebooted = result.rebooted;
        setPhase("done");
      }
    } catch (err) {
      if (isCurrent(token)) await fail(err, "", token);
    }
  }

  async function fail(err, kind = "", token = generation) {
    if (!isCurrent(token)) return;
    state.error = err?.traceback || err?.message || String(err);
    state.errorKind = kind;
    const result = await cleanup({ reboot: true });
    if (!isCurrent(token)) return;
    state.rebooted = result.rebooted;
    setPhase("error");
  }

  // --- payload preparation ---------------------------------------------------------

  async function preparePayloads(token) {
    const files = parseBundle(getCode());
    const appSource = mainSource(files);
    if (!isCurrent(token)) return;

    state.pyFiles = badgePyFiles(files).map(({ name, text }) => ({
      fname: name,
      payload: te.encode(slimPython(text)),
    }));
    state.cMods = cModules(files).map((m) => m.name);
    const native = getNativeArtifacts();
    state.nativeFiles = native.needed && native.files
      ? native.files.map((f) => ({ fname: f.fname, payload: f.payload }))
      : [];
    state.cUnbuilt = native.needed && !native.files;
    state.mpy = null;
    state.mpyError = null;
    let mpy = null;
    let mpyError = null;
    try {
      mpy = await compileMpy(appSource);
    } catch (err) {
      mpyError = err?.message || String(err);
    }
    if (!isCurrent(token)) return;
    state.mpy = mpy;
    state.mpyError = mpyError;
    if (state.phase === "pick") render();
  }

  // --- rendering --------------------------------------------------------------------

  function focusedControl() {
    const el = document.activeElement;
    if (!dialog.open || !dialog.contains(el)) return null;
    return {
      id: el.id,
      action: el.dataset?.act,
      name: el.getAttribute?.("name"),
      value: el.value,
      selectionStart: el.selectionStart,
      selectionEnd: el.selectionEnd,
    };
  }

  function restoreControl(snapshot) {
    if (!snapshot) return;
    const inDialog = (el) => Boolean(el && dialog.contains(el));
    let el = snapshot.id ? document.getElementById(snapshot.id) : null;
    if (!inDialog(el) && snapshot.action) {
      el = [...dialog.querySelectorAll("[data-act]")]
        .find((candidate) => candidate.dataset.act === snapshot.action);
    }
    if (!inDialog(el) && snapshot.name) {
      el = [...dialog.querySelectorAll("[name]")].find(
        (candidate) => candidate.name === snapshot.name && candidate.value === snapshot.value,
      );
    }
    if (!inDialog(el)) el = dialog.querySelector("button, input, a[href], summary");
    el?.focus({ preventScroll: true });
    if (
      typeof el?.setSelectionRange === "function" &&
      Number.isInteger(snapshot.selectionStart) &&
      Number.isInteger(snapshot.selectionEnd)
    ) {
      el.setSelectionRange(snapshot.selectionStart, snapshot.selectionEnd);
    }
  }

  function bar(n) {
    const pct = Math.min(100, Math.round((n / EEPROM_BUDGET) * 100));
    const cls = n > EEPROM_BUDGET ? "over" : pct > 85 ? "warn" : "";
    return `<div class="flash-bar ${cls}"><div style="width:${pct}%"></div></div>`;
  }

  function render() {
    const focused = focusedControl();
    const advancedOpen = dialog.querySelector(".flash-adv")?.open || false;
    const { phase } = state;
    let html = `<header><strong>⚡ flash to a hexpansion</strong>
      <button class="tbtn" data-act="close" title="close" aria-label="Close">✕</button></header>`;

    if (phase === "pickport" || phase === "idle") {
      html += `<div class="flash-body">
        <p>Writes the current program to a <a href="https://github.com/codemyriad/protogon"
        target="_blank" rel="noreferrer">Protogon</a> (or any writable hexpansion EEPROM)
        plugged into your badge, so it runs whenever the hexpansion is inserted.</p>
        <ol>
          <li>plug the badge into USB${mock ? " (mock badge in use)" : ""}</li>
          <li>close anything else using its serial port (mpremote, a terminal)</li>
          <li>the Protogon's P1 jumper must be <strong>open</strong> (open = writable)</li>
          <li>badge firmware <strong>v1.12.0 or newer</strong> (older can't read the
            EEPROM and wedges the slot on insert — Settings → System Update)</li>
        </ol>
        ${serialSupported() || mock
          ? `<button class="tbtn flash-primary" data-act="connect">connect the badge</button>
             <label class="flash-anydev"><input type="checkbox" id="flash-anydev">
             show all serial devices (badge not listed?)</label>`
          : `<p class="flash-err">This browser has no WebSerial — flashing needs
             Chrome or Edge on a computer. (Everything else here works fine.)</p>`}
      </div>`;
    } else if (phase === "connecting" || phase === "scanning") {
      html += `<div class="flash-body"><p class="flash-busy">
        ${phase === "connecting" ? "waiting for the port…" : "talking to the badge…"}</p>
        ${renderLog()}</div>`;
    } else if (phase === "pick") {
      html += renderPick();
    } else if (phase === "flashing") {
      html += `<div class="flash-body"><p class="flash-busy">flashing — don't unplug…</p>
        ${renderLog()}</div>`;
    } else if (phase === "flashfail") {
      html += `<div class="flash-body">${renderLog()}
        <p class="flash-err">The flash did not complete. If the header would not stick,
        the P1 jumper is probably shorted (shorted = write-protected) — open it and retry.</p>
        <p>${state.rebooted
          ? "The badge has been rebooted."
          : "The badge could not be rebooted; unplug/replug it before retrying."}</p>
        <button class="tbtn flash-primary" data-act="connect">try again</button></div>`;
    } else if (phase === "done") {
      html += `<div class="flash-body">${renderLog()}
        ${state.rebooted
          ? `<p class="flash-ok">✓ Flashed. The badge is rebooting — the hexpansion will mount
             and your app takes the screen. Short P1 afterwards to write-protect it.</p>`
          : `<p class="flash-err">The program was flashed, but the badge could not be
             rebooted automatically. Unplug/replug it to launch the new app.</p>`}
        <button class="tbtn flash-primary" data-act="connect">flash another</button>
        <button class="tbtn" data-act="close">done</button></div>`;
    } else if (phase === "error" && state.errorKind === "open") {
      html += `<div class="flash-body">
        ${portOpenHelp(state.error, esc)}
        <button class="tbtn flash-primary" data-act="connect">try again</button></div>`;
    } else if (phase === "error") {
      html += `<div class="flash-body">
        <p class="flash-err">${esc(state.error)}</p>
        <p>${state.rebooted
          ? "The badge was rebooted."
          : "The badge could not be rebooted automatically."} Unplug/replug usually
        clears a wedged port.</p>
        <button class="tbtn flash-primary" data-act="connect">try again</button></div>`;
    }

    dialog.innerHTML = html;
    if (advancedOpen) dialog.querySelector(".flash-adv")?.setAttribute("open", "");
    wire();
    restoreControl(focused);
  }

  function renderLog() {
    return `<pre class="flash-log">${state.log
      .map((l) => `<span class="${l.cls}">${esc(l.text)}</span>`)
      .join("\n")}</pre>`;
  }

  function renderPick() {
    const pyBytes = totalBytes(flashFiles(false));
    const extraCount = state.pyFiles.length - 1 + state.nativeFiles.length;
    const extraNote = extraCount > 0 ? ` (+${extraCount} module file${extraCount === 1 ? "" : "s"})` : "";
    const devs = state.devices;
    const flashable = devs.filter((d) => d.writable && d.alen === 2);
    if (state.chosen == null || !flashable.some((d) => d.port === state.chosen)) {
      state.chosen = flashable[0]?.port ?? null;
    }

    let list;
    if (!devs.length) {
      list = `<p class="flash-err">No hexpansion EEPROMs found on any port. Is the
        Protogon seated? (Ports are 1–6, clockwise from the top-right slot.)</p>`;
    } else {
      list = `<div class="flash-ports">${devs
        .map((d) => {
          const ok = d.writable && d.alen === 2;
          const label = d.name
            ? `“${esc(d.name)}” <span class="dim">(${hex4(d.vid)}:${hex4(d.pid)})</span>`
            : `blank EEPROM`;
          const why = !d.writable
            ? "write-protected — P1 jumper shorted?"
            : d.alen !== 2
              ? "small 1-byte-address EEPROM — not a Protogon"
              : d.name
                ? "will be overwritten"
                : "ready";
          return `<label class="flash-port ${ok ? "" : "off"}">
            <input type="radio" name="flash-port" value="${d.port}"
              ${ok ? "" : "disabled"} ${state.chosen === d.port ? "checked" : ""}>
            <span><strong>port ${d.port}</strong> · ${label}
            <em class="${ok ? "dim" : "err"}">${why}</em></span></label>`;
        })
        .join("")}</div>`;
    }

    const mpyBytes = state.mpy ? totalBytes(flashFiles(true)) : 0;
    const mpyLabel = state.mpy
      ? `app.mpy — compiled bytecode, ${mpyBytes} bytes${extraNote} ${bar(mpyBytes)}`
      : state.mpyError
        ? `app.mpy — <span class="err">compile failed</span>`
        : `app.mpy — compiling…`;

    // .mpy can only be chosen once it has compiled; fall back otherwise.
    if (state.form.fmt === "mpy" && !state.mpy) state.form.fmt = "py";
    const useMpy = state.form.fmt === "mpy" && state.mpy;
    const overBudget = totalBytes(flashFiles(useMpy)) > EEPROM_BUDGET;
    const cBlocked = state.cUnbuilt;

    const fwv = parseVersion(state.firmware);
    const fwWarn =
      fwv && versionBelow(fwv, MIN_FIRMWARE)
        ? `<p class="flash-err">⚠ badge firmware ${esc(state.firmware)} predates the
           EEPROM fix (v1.12.0). It cannot mount the hexpansion and may have wedged
           the slot on insert. Update via Settings → System Update, then reseat the
           Protogon. Flashing may still succeed but the badge won't run it until updated.</p>`
        : "";

    return `<div class="flash-body">
      ${fwWarn}
      ${list}
      <div class="flash-opts">
        <label>name on the badge
          <input id="flash-name" maxlength="9" value="${esc(state.form.name)}" spellcheck="false">
        </label>
        <fieldset>
          <legend>format</legend>
          <label><input type="radio" name="flash-fmt" id="flash-fmt-py"
            ${state.form.fmt === "py" ? "checked" : ""}>
            app.py — source, comments stripped, ${pyBytes} bytes${extraNote} ${bar(pyBytes)}</label>
          <label><input type="radio" name="flash-fmt" id="flash-fmt-mpy"
            ${state.mpy ? "" : "disabled"} ${useMpy ? "checked" : ""}> ${mpyLabel}</label>
          <p class="dim flash-note">.mpy is ~half the size but tied to the firmware's
          bytecode format — after a major firmware update, reflash. .py keeps working.</p>
          ${state.mpyError ? `<pre class="flash-log err">${esc(state.mpyError)}</pre>` : ""}
        </fieldset>
        <details class="flash-adv"><summary>advanced (vid/pid)</summary>
          <p class="dim flash-note">All apps from this editor share one “personal experiment”
          id (0xCAFE:0x7063) — the badge shows the name above, not the id, so they
          don't collide. Only change this if you're building a real, registered
          hexpansion (<a href="https://github.com/emfcamp/hexpansion-firmwares"
          target="_blank" rel="noreferrer">registry</a>).</p>
          <label>vid <input id="flash-vid" value="${esc(state.form.vid)}" size="6"></label>
          <label>pid <input id="flash-pid" value="${esc(state.form.pid)}" size="6"></label>
        </details>
      </div>
      ${cBlocked
        ? `<p class="flash-err">This project's C module${state.cMods.length === 1 ? "" : "s"}
           (${state.cMods.map(esc).join(", ")}) ${state.cMods.length === 1 ? "isn't" : "aren't"}
           compiled yet — close this dialog and press <b>build for badge</b> in the bar
           under the file tabs, then flash again.</p>`
        : ""}
      <button class="tbtn flash-primary" data-act="flash"
        ${state.chosen == null || overBudget || cBlocked ? "disabled" : ""}>
        flash port ${state.chosen ?? "—"}</button>
      ${overBudget ? `<span class="err">too big for the ~${(EEPROM_BUDGET / 1024).toFixed(1)} KB EEPROM budget</span>` : ""}
      <button class="tbtn" data-act="rescan">rescan</button>
    </div>`;
  }

  function wire() {
    for (const button of dialog.querySelectorAll('[data-act="close"]')) {
      button.addEventListener("click", () => dialog.close());
    }
    dialog.querySelector('[data-act="connect"]')?.addEventListener("click", async () => {
      const token = generation;
      if (state.phase === "connecting") return;
      const anyDevice = $("#flash-anydev")?.checked;
      setPhase("connecting");
      await cleanup({ reboot: false }); // "flash another": fresh session
      if (isCurrent(token)) void startOperation(() => connectAndScan(anyDevice, token));
    });
    dialog.querySelector('[data-act="flash"]')?.addEventListener("click", () => {
      const token = generation;
      void startOperation(() => flash(token));
    });
    dialog.querySelector('[data-act="rescan"]')?.addEventListener("click", async () => {
      const token = generation;
      if (state.phase !== "pick") return;
      setPhase("connecting");
      await cleanup({ reboot: true });
      if (isCurrent(token)) void startOperation(() => connectAndScan(false, token));
    });
    for (const radio of dialog.querySelectorAll('input[name="flash-port"]')) {
      radio.addEventListener("change", () => {
        state.chosen = Number(radio.value);
        render();
      });
    }
    for (const radio of dialog.querySelectorAll('input[name="flash-fmt"]')) {
      radio.addEventListener("change", () => {
        if (radio.checked) state.form.fmt = radio.id === "flash-fmt-mpy" ? "mpy" : "py";
        render(); // refresh the size bar + over-budget gate
      });
    }
    // Text inputs write straight to state on the way in; do NOT re-render (it
    // would rebuild the input and drop the caret).
    const nameEl = dialog.querySelector("#flash-name");
    nameEl?.addEventListener("input", () => (state.form.name = nameEl.value));
    const vidEl = dialog.querySelector("#flash-vid");
    vidEl?.addEventListener("input", () => (state.form.vid = vidEl.value));
    const pidEl = dialog.querySelector("#flash-pid");
    pidEl?.addEventListener("input", () => (state.form.pid = pidEl.value));
  }

  // --- entry ----------------------------------------------------------------------

  $("#btn-flash").addEventListener("click", () => {
    const token = ++generation;
    state.phase = "pickport";
    state.log = [];
    state.devices = [];
    state.chosen = null;
    state.firmware = undefined;
    state.pyFiles = [];
    state.cMods = [];
    state.mpy = null;
    state.mpyError = null;
    state.error = "";
    state.errorKind = "";
    state.rebooted = false;
    state.form = { name: appName(), fmt: "py", vid: hex4(DEFAULT_VID), pid: hex4(DEFAULT_PID) };
    render();
    dialog.showModal();
    void preparePayloads(token);
  });

  dialog.addEventListener("close", () => {
    generation += 1;
    state.phase = "idle"; // no render: the dialog is closed
    // Let an in-flight REPL command reach its prompt before rebooting. This
    // avoids two consumers racing over the same raw-REPL byte stream.
    const after = state.client && state.interrupted ? activeTask : null;
    void cleanup({ reboot: true, after });
  });

  return {
    // QA hooks
    state,
    open: () => $("#btn-flash").click(),
  };
}

function parseHex(text, fallback) {
  const n = parseInt(String(text).replace(/^0x/i, ""), 16);
  return Number.isInteger(n) && n >= 0 && n <= 0xffff ? n : fallback;
}

const hex4 = (n) => "0x" + n.toString(16).toUpperCase().padStart(4, "0");
