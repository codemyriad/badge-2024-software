// app.js — the page: editor on the left, a live badge on the right.
//
// The badge (Pyodide + real firmware scheduler + ctx.wasm) runs in a Worker;
// this file owns everything the user touches: the CodeMirror pane, the demo
// gallery, badge chrome (LED glows, button hotspots, pointer-tilt IMU), the
// pause/step/speed transport, and the watchdog that reboots the worker if an
// edit ever wedges Python (the editor itself can never freeze).

import {
  createEditor,
  showRuntimeError,
  clearRuntimeError,
  replaceDoc,
  setEditable,
} from "./editor.js";
import { initLibrary } from "./library.js";
import { initFlash } from "./flash.js";
import { initBadge } from "./badge.js";
import { initFloat } from "./float.js";
import { initDevice } from "./device.js";
import * as previews from "./previews.js";

const $ = (sel) => document.querySelector(sel);

// --- badge geometry (fractions of the 733x733 sim badge photo) -------------
const LED_POS = [
  [443, 90], [573, 163], [646, 293], [646, 440], [573, 566], [443, 640],
  [296, 640], [173, 566], [93, 440], [93, 293], [173, 163], [296, 90],
];
// Physical buttons A..F, clockwise from top. Bit order matches boot.py.
const BUTTONS = [
  { pos: [370, 33], label: "A", key: "ArrowUp", hint: "up" },
  { pos: [670, 190], label: "B", key: "ArrowRight", hint: "right" },
  { pos: [670, 540], label: "C", key: "Enter", hint: "confirm" },
  { pos: [370, 710], label: "D", key: "ArrowDown", hint: "down" },
  { pos: [75, 540], label: "E", key: "ArrowLeft", hint: "left" },
  { pos: [85, 190], label: "F", key: "Escape", hint: "cancel" },
];

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let worker = null;
let workerReady = false;
let lastGoodSrc = null; // last source the badge accepted
let buttonBits = 0;
let paused = false;
let library = null;
let editor = null;
let bootedOnce = false;
let swapSeq = 0;
const swapSrcById = new Map(); // in-flight swap id -> source we sent
let currentSpeed = 1;
// Badge pace: throttle the emulator to the estimated speed of real hardware,
// so the fps readout predicts hardware fps. On by default — judging "will
// this be smooth on a badge" is what the emulator is for. The persisted
// "Emulate slow speed" toggle gives full browser speed back when disabled.
let badgePace = true;
try {
  badgePace = localStorage.getItem("tlp.pace.v1") !== "off";
} catch {
  /* private mode/quota: default stands, preference just won't persist */
}
let pongPending = false;
let lastPingAt = 0;
let isStale = false;
let captureTimer = null;
let pregenStarted = false;
let bootTimer = null;
let stabilityTimer = null;
let runtimeFailedSrc = null;
let desiredSrc = null;
let retryDesiredOnRecovery = false;
let recoveryRejectedSrc = null;
let lastRecoverySrc = null;
let lastRecoveryAt = 0;
let consecutiveRecoveries = 0;
const stableSources = []; // at most two sources that ran without an early crash

const BOOT_TIMEOUT_MS = 90000;
const STABILITY_MS = 3000;

// ---------------------------------------------------------------------------
// Badge chrome
// ---------------------------------------------------------------------------
function pct(v) {
  return `${((v / 733) * 100).toFixed(2)}%`;
}

function buildBadge() {
  const badge = $("#badge");

  for (const [x, y] of LED_POS) {
    const el = document.createElement("div");
    el.className = "led";
    el.style.left = pct(x);
    el.style.top = pct(y);
    badge.appendChild(el);
  }

  for (let i = 0; i < BUTTONS.length; i++) {
    const b = BUTTONS[i];
    const el = document.createElement("div");
    el.className = "btn-hotspot";
    el.style.left = pct(b.pos[0]);
    el.style.top = pct(b.pos[1]);
    el.title = `${b.label} · ${b.hint} (${b.key})`;
    el.innerHTML = `<span>${b.label}</span>`;
    el.addEventListener("pointerdown", (ev) => {
      ev.preventDefault();
      el.setPointerCapture(ev.pointerId);
      setButton(i, true);
    });
    const release = () => setButton(i, false);
    el.addEventListener("pointerup", release);
    el.addEventListener("pointercancel", release);
    badge.appendChild(el);
    b.el = el;
  }

  // Pointer tilt = IMU. Hover moves a virtual bubble level toward the pointer.
  let rafPending = false;
  badge.addEventListener("pointermove", (ev) => {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      const r = badge.getBoundingClientRect();
      const nx = ((ev.clientX - r.left) / r.width - 0.5) * 2; // -1..1
      const ny = ((ev.clientY - r.top) / r.height - 0.5) * 2;
      // Tilt "toward" the pointer, in m/s^2 (badge apps expect ~±4.9 ≈ 30°).
      send({ type: "acc", x: nx * 4.9, y: ny * 4.9 });
    });
  });
  badge.addEventListener("pointerleave", () => send({ type: "acc", x: 0, y: 0 }));
}

function setButton(i, down) {
  const bit = 1 << i;
  const next = down ? buttonBits | bit : buttonBits & ~bit;
  if (next === buttonBits) return;
  buttonBits = next;
  BUTTONS[i].el?.classList.toggle("held", down);
  send({ type: "buttons", bits: buttonBits });
}

function bindKeyboard() {
  const keyIndex = new Map(BUTTONS.map((b, i) => [b.key, i]));
  const shouldIgnore = (ev) =>
    $("#editor").contains(ev.target) ||
    (ev.target instanceof Element &&
      ev.target.closest("button, input, select, textarea, a, summary, dialog"));
  window.addEventListener("keydown", (ev) => {
    // Esc dismisses the programs drawer (like every other overlay here) instead
    // of reaching the badge as its CANCEL button and minimising the app.
    // Dialogs keep their native Esc handling.
    if (
      ev.key === "Escape" &&
      !$("#drawer").hidden &&
      !(ev.target instanceof Element && ev.target.closest("dialog"))
    ) {
      setDrawer(false);
      return;
    }
    if (shouldIgnore(ev) || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const i = keyIndex.get(ev.key);
    if (i === undefined) return;
    ev.preventDefault();
    setButton(i, true);
  });
  window.addEventListener("keyup", (ev) => {
    const i = keyIndex.get(ev.key);
    if (i === undefined) return;
    setButton(i, false);
  });
  window.addEventListener("blur", () => {
    for (let i = 0; i < 6; i++) setButton(i, false);
  });
}

function renderLeds(colors) {
  // colors: 19 entries, ring = indices 1..12 (matches tildagonos.leds[1..12])
  const els = document.querySelectorAll("#badge .led");
  for (let i = 0; i < 12; i++) {
    const c = colors[i + 1] || [0, 0, 0];
    const [r, g, b] = c.map((v) => Math.round(Math.min(1, Math.max(0, v)) * 255));
    const el = els[i];
    if (r || g || b) {
      el.style.background = `rgb(${r},${g},${b})`;
      el.style.boxShadow = `0 0 14px 5px rgba(${r},${g},${b},0.55)`;
    } else {
      el.style.background = "rgba(255,255,255,0.06)";
      el.style.boxShadow = "none";
    }
  }
}

// ---------------------------------------------------------------------------
// Worker lifecycle
// ---------------------------------------------------------------------------
function send(msg) {
  worker?.postMessage(msg);
}

function requestSwap(src, { trackDesired = true } = {}) {
  if (trackDesired) {
    if (desiredSrc !== src) {
      consecutiveRecoveries = 0;
      lastRecoverySrc = null;
    }
    desiredSrc = src;
  }
  if (src !== lastGoodSrc) setStale(true);
  if (!worker) {
    spawnWorker(src);
    return;
  }
  const id = ++swapSeq;
  swapSrcById.set(id, src);
  send({ type: "swap", src, id });
}

function noteAcceptedSource(src) {
  lastGoodSrc = src;
  clearTimeout(stabilityTimer);
  stabilityTimer = setTimeout(() => {
    if (!workerReady || lastGoodSrc !== src) return;
    const old = stableSources.indexOf(src);
    if (old >= 0) stableSources.splice(old, 1);
    stableSources.push(src);
    while (stableSources.length > 2) stableSources.shift();
  }, STABILITY_MS);
}

function fallbackAfterSourceFailure(src) {
  clearTimeout(stabilityTimer);
  for (let i = stableSources.length - 1; i >= 0; i--) {
    if (stableSources[i] === src) stableSources.splice(i, 1);
  }
  return stableSources.at(-1) || null;
}

function bootStatus(text, isError = false) {
  const el = $("#screen-boot");
  el.hidden = !text;
  el.textContent = text || "";
  el.classList.toggle("error", isError);
}

function spawnWorker(src) {
  workerReady = false;
  pongPending = false;
  clearTimeout(bootTimer);
  clearTimeout(stabilityTimer);
  if (worker) {
    worker.onmessage = null; // a dead worker's queued messages must not land
    worker.onerror = null;
    worker.onmessageerror = null;
    worker.terminate();
  }
  swapSrcById.clear();
  clearTimeout(captureTimer); // don't snapshot a badge that is mid-reboot

  // transferControlToOffscreen is once-per-element: rebuild the canvas node.
  const old = $("#screen");
  const canvas = old.cloneNode(false);
  old.replaceWith(canvas);

  const BUILD = typeof __BUILD_ID__ === "string" ? __BUILD_ID__ : "dev";
  worker = new Worker(new URL(`./sim-worker.js?b=${BUILD}`, import.meta.url), {
    type: "module",
  });
  const spawned = worker;
  worker.onmessage = (ev) => onWorkerMessage(ev.data);
  worker.onerror = (ev) => {
    ev.preventDefault();
    if (worker === spawned) failWorkerBoot(ev.message || "worker failed to load");
  };
  worker.onmessageerror = () => {
    if (worker === spawned) failWorkerBoot("worker sent an unreadable message");
  };

  const offscreen = canvas.transferControlToOffscreen();
  worker.postMessage({ type: "init", canvas: offscreen }, [offscreen]);
  bootStatus(bootedOnce ? "rebooting badge…" : "booting badge…");

  if (src) requestSwap(src, { trackDesired: false });
  if (paused) send({ type: "clock", paused: true });
  if (currentSpeed !== 1) send({ type: "clock", speed: currentSpeed });
  send({ type: "pace", on: badgePace });
  // A worker spawned (or respawned by the watchdog) in a hidden tab must not
  // burn CPU until the tab is looked at again.
  if (document.visibilityState !== "visible") {
    send({ type: "visibility", hidden: true });
  }

  bootTimer = setTimeout(() => {
    if (worker === spawned && !workerReady) {
      failWorkerBoot("timed out while booting the badge simulator");
    }
  }, BOOT_TIMEOUT_MS);
}

function failWorkerBoot(message) {
  clearTimeout(bootTimer);
  workerReady = false;
  pongPending = false;
  if (worker) {
    worker.onmessage = null;
    worker.onerror = null;
    worker.onmessageerror = null;
    worker.terminate();
    worker = null;
  }
  bootStatus("badge failed to boot — see console panel", true);
  logConsole(message, "err");
}

function recoverWorker(message, { failedSrc = null, sourceFailed = false } = {}) {
  const fallback = sourceFailed ? fallbackAfterSourceFailure(failedSrc) : lastGoodSrc;
  const source = fallback || (sourceFailed
    ? failedSrc
    : desiredSrc?.trim() && desiredSrc !== failedSrc ? desiredSrc : null);

  const now = Date.now();
  if (source === lastRecoverySrc && now - lastRecoveryAt < 60000) {
    consecutiveRecoveries++;
  } else {
    lastRecoverySrc = source;
    consecutiveRecoveries = 1;
  }
  lastRecoveryAt = now;

  logConsole(message, "err");
  if (consecutiveRecoveries > 3) {
    retryDesiredOnRecovery = false;
    failWorkerBoot("badge repeatedly crashed while recovering; edit the code or press reset to retry");
    setStale(true);
    return;
  }

  retryDesiredOnRecovery = true;
  recoveryRejectedSrc = failedSrc;
  spawnWorker(source);
}

function onWorkerMessage(msg) {
  switch (msg.type) {
    case "progress":
      bootStatus(msg.stage + "…");
      break;
    case "ready":
      workerReady = true;
      bootedOnce = true;
      clearTimeout(bootTimer);
      bootStatus("");
      // Once the visible badge is comfortably up, fill in gallery thumbnails
      // that have never been captured (throwaway background worker).
      if (!pregenStarted) {
        pregenStarted = true;
        setTimeout(async () => {
          if (!library) return;
          previews.startPregen(await library.getPregenItems());
        }, 8000);
      }
      break;
    case "swapped": {
      const sent = swapSrcById.get(msg.id);
      swapSrcById.delete(msg.id);
      if (msg.ok && sent !== undefined) {
        noteAcceptedSource(sent);
        if (sent === desiredSrc && sent !== lastRecoverySrc) {
          consecutiveRecoveries = 0;
          lastRecoverySrc = null;
        }
        if (sent === editor.state.doc.toString()) {
          // Keep a delayed-crash diagnostic pinned when recovery retries the
          // same source. A genuinely new accepted edit clears it.
          if (runtimeFailedSrc !== sent) {
            runtimeFailedSrc = null;
            clearRuntimeError(editor);
          }
          setStale(false);
          // Thumbnail: snapshot the screen once the app has ~3 s of life in
          // it. The key/hash ride along and come back with the frame, so a
          // capture that outlives a script switch can't be filed under the
          // wrong card (the worker answers in message order; by receipt time
          // a mismatched tag or a stale badge means "drop it").
          scheduleCapture(sent);
        } else {
          setStale(true);
        }
        if (retryDesiredOnRecovery) {
          retryDesiredOnRecovery = false;
          const retry = desiredSrc;
          const rejected = recoveryRejectedSrc;
          recoveryRejectedSrc = null;
          const alreadyQueued = [...swapSrcById.values()].includes(retry);
          if (retry?.trim() && retry !== sent && retry !== rejected && !alreadyQueued) {
            requestSwap(retry, { trackDesired: false });
          }
        }
      } else if (!msg.ok) {
        setStale(true);
      }
      break;
    }
    case "captured": {
      if (!msg.bitmap) break;
      const tag = msg.id;
      const currentHash = previews.hashSrc(editor.state.doc.toString());
      const isCurrent =
        tag?.key &&
        library &&
        !isStale &&
        tag.key === library.currentKey() &&
        tag.hash === currentHash;
      if (!isCurrent) {
        msg.bitmap.close();
        break;
      }
      const url = previews.encodeBitmap(msg.bitmap);
      if (library.wantsCapture(tag)) {
        previews.record(tag.key, tag.hash, url);
      } else {
        // A demo back at its shipped source: the bundled preview is the truth
        // again, so retire any cached draft-era capture.
        previews.dropPreview(tag.key);
      }
      break;
    }
    case "apperror": {
      if (msg.kind === "fatal") {
        runtimeFailedSrc = lastGoodSrc;
        recoverWorker(`✗ badge OS crashed: ${msg.message} — recovering`, {
          failedSrc: lastGoodSrc,
          sourceFailed: true,
        });
        break;
      }
      const line = msg.line ?? 1;
      showRuntimeError(editor, line, msg.message);
      setStale(true);
      if (msg.kind === "crash") {
        runtimeFailedSrc = lastGoodSrc;
        recoverWorker(`✗ ${msg.message} — rebooting with stable code`, {
          failedSrc: lastGoodSrc,
          sourceFailed: true,
        });
      }
      break;
    }
    case "leds":
      renderLeds(msg.colors);
      break;
    case "stats":
      // Under badge pace the frame rate IS the estimate of hardware fps —
      // say so with the ≈ instead of presenting it as a measurement.
      $("#stat-fps").textContent = msg.pace ? `≈${msg.fps} fps` : `${msg.fps} fps`;
      $("#stat-fps").title = msg.pace
        ? "estimated frame rate on a real badge (badge pace is on)"
        : "emulator frame rate (badge pace is off — a real badge is slower)";
      $("#stat-t").textContent = `t ${msg.tSec.toFixed(1)}s`;
      break;
    case "print":
      logConsole(msg.text, msg.stream);
      break;
    case "pong":
      pongPending = false;
      break;
    case "reset":
      if (!msg.ok) {
        setStale(true);
        logConsole("✗ could not reset the running app", "err");
      }
      break;
    case "fatal":
      failWorkerBoot(msg.message);
      break;
  }
}

function startWatchdog() {
  // Reboot only when a ping actually went unanswered. Judging by "time since
  // last pong" would false-positive in hidden tabs, where browsers throttle
  // this interval to once a minute but the worker still answers instantly.
  setInterval(() => {
    if (!workerReady) return;
    if (document.visibilityState === "hidden") {
      pongPending = false;
      return;
    }
    if (pongPending) {
      if (performance.now() - lastPingAt > 4000) {
        pongPending = false;
        // A swap runs synchronously in the worker. If one is outstanding, that
        // candidate wedged while lastGoodSrc was still healthy. Only invalidate
        // the accepted source when there is no in-flight candidate to blame.
        const failedCandidate = swapSrcById.values().next().value;
        const acceptedSourceFailed = failedCandidate === undefined;
        const failedSrc = acceptedSourceFailed ? lastGoodSrc : failedCandidate;
        runtimeFailedSrc = failedSrc;
        setStale(true);
        recoverWorker("⟳ badge stopped responding (infinite loop?) — rebooting", {
          failedSrc,
          sourceFailed: acceptedSourceFailed,
        });
      }
      return;
    }
    pongPending = true;
    lastPingAt = performance.now();
    send({ type: "ping", id: lastPingAt });
  }, 1000);

  document.addEventListener("visibilitychange", () => {
    // A suspended tab can resume before its queued pong is delivered. Discard
    // that old deadline and let the next visible interval start a fresh ping.
    pongPending = false;
  });
}

function scheduleCapture(src) {
  clearTimeout(captureTimer);
  const tag = { key: library?.currentKey(), hash: previews.hashSrc(src) };
  if (!tag.key) return;
  captureTimer = setTimeout(() => send({ type: "capture", id: tag }), 3000);
}

function setStale(stale) {
  isStale = stale;
  $("#stale-dot").hidden = !stale;
  const dot = $("#run-dot");
  dot.classList.toggle("stale", stale);
  dot.title = stale
    ? "the badge is running the last working code, not this edit"
    : "the badge is running this code";
}

// ---------------------------------------------------------------------------
// Console panel
// ---------------------------------------------------------------------------
function logConsole(text, stream) {
  const pre = $("#console-log");
  for (const line of String(text).split("\n")) {
    if (!line.trim()) continue;
    const span = document.createElement("span");
    span.className = stream === "err" ? "c-err" : "c-out";
    span.textContent = line + "\n";
    pre.appendChild(span);
  }
  while (pre.childNodes.length > 300) pre.removeChild(pre.firstChild);
  pre.scrollTop = pre.scrollHeight;
}

// ---------------------------------------------------------------------------
// Transport (pause / step / reset / speed)
// ---------------------------------------------------------------------------
function bindTransport() {
  const pauseBtn = $("#btn-pause");
  pauseBtn.addEventListener("click", () => {
    paused = !paused;
    pauseBtn.textContent = paused ? "▶" : "❚❚";
    pauseBtn.title = paused ? "resume badge time" : "pause badge time";
    send({ type: "clock", paused });
    $("#btn-step").disabled = !paused;
  });
  $("#btn-step").addEventListener("click", () => send({ type: "step", ms: 50 }));
  $("#btn-reset").addEventListener("click", () => {
    if (worker) send({ type: "reset" });
    else {
      consecutiveRecoveries = 0;
      lastRecoverySrc = null;
      spawnWorker(desiredSrc?.trim() ? desiredSrc : lastGoodSrc);
    }
  });
  const paceToggle = $("#pace");
  const paintPace = () => {
    paceToggle.checked = badgePace;
    const title = badgePace
      ? "Emulating the approximate speed of a real ESP32 badge"
      : "Running at full browser speed; real badge performance will be slower";
    $("#pace-wrap").title = title;
    paceToggle.setAttribute("aria-label", title);
  };
  paintPace();
  paceToggle.addEventListener("change", () => {
    badgePace = paceToggle.checked;
    paintPace();
    send({ type: "pace", on: badgePace });
    try {
      localStorage.setItem("tlp.pace.v1", badgePace ? "on" : "off");
    } catch {
      /* non-persistent contexts: session-only toggle */
    }
  });
  const speed = $("#speed");
  // The design's slider has a lime fill up to the knob; a plain range input
  // only tints the thumb, so paint the track with a two-stop gradient.
  const paintSpeed = () => {
    const min = parseFloat(speed.min);
    const max = parseFloat(speed.max);
    const pct = ((parseFloat(speed.value) - min) / (max - min)) * 100;
    speed.style.background =
      `linear-gradient(to right, var(--accent) 0 ${pct}%, #2a2a2a ${pct}% 100%)`;
  };
  paintSpeed();
  speed.addEventListener("input", () => {
    paintSpeed();
    const s = Math.pow(10, parseFloat(speed.value));
    currentSpeed = s;
    $("#speed-label").textContent = `${s.toFixed(s < 1 ? 2 : 1)}×`;
    send({ type: "clock", speed: s });
  });
}

// ---------------------------------------------------------------------------
// Chrome: programs drawer, info window, "new" button
// ---------------------------------------------------------------------------
function setDrawer(open) {
  // The drawer defaults closed (1B lands straight in the editor); it isn't a
  // remembered preference, so no persistence — just the live overlay state.
  $("#drawer").hidden = !open;
  document.body.classList.toggle("drawer-open", open);
  $("#btn-programs").setAttribute("aria-expanded", String(open));
}

function drawerIsOpen() {
  return !$("#drawer").hidden;
}

function bindChrome({ newSnippet }) {
  // Programs drawer: a slide-in overlay over the editor + emulator, opened on
  // demand from the top bar. Closed by default on every screen.
  $("#btn-programs").addEventListener("click", () => setDrawer(!drawerIsOpen()));
  $("#btn-drawer-close").addEventListener("click", () => setDrawer(false));
  $("#drawer-scrim").addEventListener("click", () => setDrawer(false));

  // Info window: the ? button opens it; ✕, backdrop click, or Esc close it.
  const info = $("#info-dialog");
  $("#btn-info-top").addEventListener("click", () => info.showModal());
  $("#btn-info-close").addEventListener("click", () => info.close());
  info.addEventListener("click", (ev) => {
    if (ev.target === info) info.close(); // backdrop
  });

  $("#btn-new-top").addEventListener("click", newSnippet);
}

// ---------------------------------------------------------------------------
// Wire-up
// ---------------------------------------------------------------------------
async function main() {
  buildBadge();
  bindKeyboard();
  bindTransport();
  const float = initFloat();
  const device = initDevice();
  // Authorizing a badge inside the flash (or on-badge) dialog adds a port
  // without firing a `connect` event — re-derive the pill's state on close.
  $("#flash-dialog").addEventListener("close", () => device.refresh());
  $("#badge-dialog").addEventListener("close", () => device.refresh());
  bindChrome({ newSnippet: () => library?.switchTo({ kind: "new" }) });

  const editorHost = $("#editor");
  const editorPane = $("#editor-pane");
  editorPane.inert = true;
  editorPane.setAttribute("aria-busy", "true");
  editor = createEditor({
    parent: editorHost,
    doc: "",
    onChange: (src) => {
      library?.onCodeChanged(src);
    },
    onRun: (src) => {
      if (!src.trim()) {
        desiredSrc = src;
        clearTimeout(captureTimer);
        setStale(true);
        return;
      }
      requestSwap(src);
    },
  });

  spawnWorker();
  startWatchdog();

  // A backgrounded tab suspends the badge outright (the worker parks every
  // Python wakeup and freezes badge time) — a forgotten editor tab must cost
  // nothing. Everything resumes exactly where it stopped on return.
  document.addEventListener("visibilitychange", () => {
    send({ type: "visibility", hidden: document.visibilityState !== "visible" });
  });

  // Assigned after initLibrary returns; the drawer's ⚡ quick actions can fire
  // before then and guard on it.
  let flash = null;

  // On-badge editing: reads/writes the apps installed on the physical badge over
  // the same WebSerial REPL as flashing. Owns its own progress/error modal.
  const mock = new URLSearchParams(location.search).has("mockserial");
  const badge = initBadge({ mock });

  // The programs library owns the drawer cards, the editor toolbar and the
  // hash.
  library = await initLibrary({
    // Compiled (.mpy) on-badge apps open view-only; library toggles this per ref.
    setEditable: (editable) => setEditable(editor, editable),
    badge,
    setCode: (src) => replaceDoc(editor, src),
    getCode: () => editor.state.doc.toString(),
    onTitle: (name) => {
      document.title = `${name} · Tildagon live badge editor`;
    },
    // Picking a card loads it AND closes the drawer, so the code and badge are
    // immediately front and centre.
    onPicked: () => setDrawer(false),
    onFlashRequest: async (ref) => {
      // Cards are clickable while the first demo is still loading; until
      // library/flash exist there is nothing to flash yet.
      if (!library || !flash) return;
      if (!(await library.switchTo(ref))) return;
      setDrawer(false);
      flash.open();
    },
  });
  editorPane.inert = false;
  editorPane.removeAttribute("aria-busy");

  flash = initFlash({
    getCode: () => editor.state.doc.toString(),
    getName: () => library.currentName(),
  });

  // Long-running scripts keep evolving visually: refresh the running
  // script's gallery thumbnail every so often.
  setInterval(() => {
    if (!workerReady || paused || isStale || !library) return;
    if (document.visibilityState !== "visible") return;
    const key = library.currentKey();
    if (!key) return;
    send({
      type: "capture",
      id: { key, hash: previews.hashSrc(editor.state.doc.toString()) },
    });
  }, 10000);

  // Small hook for headless QA (and console tinkerers).
  window.playground = {
    editor,
    send,
    library,
    flash,
    badge,
    float,
    device,
    previews,
    setCode: (src) => replaceDoc(editor, src),
    getCode: () => editor.state.doc.toString(),
    isReady: () => workerReady,
    lastGood: () => lastGoodSrc,
    setDrawer,
  };
}

main().catch((err) => {
  console.error(err);
  failWorkerBoot(String(err?.stack || err));
  bootStatus("editor failed to start — see console panel", true);
});
