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
  languageForFile,
} from "./editor.js";
import {
  MAIN_FILE,
  parseBundle,
  makeBundle,
  listFiles,
  cModules,
  moduleNameError,
  cModuleTemplate,
  ensureImportShim,
} from "./files.js";
import { buildProject, artifactFiles } from "./build.js";
import { buildPreview } from "./preview-build.js";
import { initSensors } from "./sensors.js";
import { initPwa } from "./pwa.js";
import { initLibrary } from "./library.js";
import { initFlash } from "./flash.js";
import { initBadge } from "./badge.js";
import { initFloat } from "./float.js";
import { initDevice } from "./device.js";
import * as previews from "./previews.js";
import {
  classifyPreviewState,
  findOldestPendingOperation,
  selectRecoverySource,
} from "./run-state.js";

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
let sensors = null; // merged IMU sources (device motion / hover / tilt pad)
// `runningSrc` belongs to the current Worker. `lastGoodSrc` is only recovery
// history: carrying it across a Worker reboot is useful, but claiming that the
// new Worker is already running it is not.
let runningSrc = null;
let runningGeneration = null;
let lastGoodSrc = null;
let buttonBits = 0;
let paused = false;
let library = null;
let editor = null;
let bootedOnce = false;
let operationSeq = 0;
const swapSrcById = new Map(); // in-flight swap id -> source we sent
const resetIds = new Set(); // in-flight reset ids, sharing ordering with swaps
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
let isStale = true;
let captureTimer = null;
let pregenStarted = false;
let bootTimer = null;
let stabilityTimer = null;
let runtimeFailedSrc = null;
let desiredSrc = null;
let editorSrc = null;
let desiredPending = false;
let previewUnavailable = false;
let diagnosticSrc = null;
let diagnosticKind = null;
let diagnosticFile = null;
let diagnosticLine = null;
let diagnosticMessage = null;
let retryDesiredOnRecovery = false;
let recoveryRejectedSrc = null;
let recoveryFallbackId = null;
let lastRecoverySrc = null;
let lastRecoveryAt = 0;
let consecutiveRecoveries = 0;
const stableSources = []; // at most two sources that ran without an early crash

const BOOT_TIMEOUT_MS = 90000;
const STABILITY_MS = 3000;

// ---------------------------------------------------------------------------
// The open project: a map of file name -> text, one file visible at a time.
// Everything downstream of the editor (drafts, run-state, the worker swap,
// previews) sees the whole project as ONE bundle string (files.js), so a
// Python-only project behaves byte-for-byte like the old single-file editor.
// ---------------------------------------------------------------------------
const project = {
  files: { [MAIN_FILE]: "" },
  active: MAIN_FILE,
  editable: true,
};

function getBundle() {
  return makeBundle(project.files);
}

// Load a bundle into the project, keeping the active tab when it survives.
function setProjectFromBundle(bundle) {
  project.files = parseBundle(bundle);
  if (!(project.active in project.files)) project.active = MAIN_FILE;
}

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
  // Routed through the sensors module so it can merge with the tilt pad and
  // real device motion (hover wins while hovering, then releases).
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
      sensors?.setHover(nx * 4.9, ny * 4.9);
    });
  });
  badge.addEventListener("pointerleave", () => sensors?.setHover(null, null));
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
    Boolean(document.querySelector("dialog[open]")) ||
    !$("#drawer").hidden ||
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

function pendingOperationCount() {
  return swapSrcById.size + resetIds.size;
}

function clearDiagnostic() {
  if (editor) clearRuntimeError(editor);
  diagnosticSrc = null;
  diagnosticKind = null;
  diagnosticFile = null;
  diagnosticLine = null;
  diagnosticMessage = null;
  renderTabs();
}

// A diagnostic names the project file it belongs to. It is pinned in the
// editor only while that file's tab is active; other tabs show an error dot
// and re-pin it when opened.
function showDiagnosticFor(src, kind, line, message, file = MAIN_FILE) {
  if (!editor || previewUnavailable || src == null || src !== editorSrc) return false;
  diagnosticSrc = src;
  diagnosticKind = kind;
  diagnosticFile = file in project.files ? file : MAIN_FILE;
  diagnosticLine = line ?? 1;
  diagnosticMessage = message;
  if (diagnosticFile === project.active) {
    showRuntimeError(editor, diagnosticLine, message);
  } else {
    clearRuntimeError(editor);
  }
  renderTabs();
  return true;
}

// Called by the editor's immediate change hook, before the debounced emulator
// swap. This makes the dot truthful while the user is typing rather than only
// after the Worker eventually sees the edit.
function noteEditorSource(src, { run = true } = {}) {
  const changed = editorSrc !== src || previewUnavailable !== !run;
  editorSrc = src;
  previewUnavailable = !run;

  if (!run) {
    desiredPending = false;
    clearTimeout(captureTimer);
    if (changed) {
      runtimeFailedSrc = null;
      clearDiagnostic();
    }
    renderRunState();
    return;
  }

  if (desiredSrc !== src) {
    desiredSrc = src;
    consecutiveRecoveries = 0;
    lastRecoverySrc = null;
    lastRecoveryAt = 0;
    runtimeFailedSrc = null;
    if (diagnosticSrc !== null && diagnosticSrc !== src) clearDiagnostic();
  }
  desiredPending = Boolean(src.trim()) && (
    runningSrc !== src || pendingOperationCount() > 0
  );
  if (!src.trim()) clearTimeout(captureTimer);
  renderRunState();
  scheduleNativeBuildCheck(src);
}

// ---------------------------------------------------------------------------
// Native preview: the C modules of a bundle, compiled to run in the SIM.
// ---------------------------------------------------------------------------
// A bundle with native/<mod>.c can't be swapped until those modules are
// compiled to WebAssembly and injected into the worker's Pyodide. This mirrors
// the desiredPending machinery: while compiling, the swap is "pending"; on
// failure a diagnostic pins to the C line and the last good app keeps running;
// on success the modules are sent (a `native` message) right before the swap.
const nativePreviewCache = new Map(); // bundle -> {name: Uint8Array}
const nativePreviewStatus = new Map(); // bundle -> "building"|"failed"|"unavailable"
let nativePreviewSeq = 0;

function bundleHasC(src) {
  return cModules(parseBundle(src)).length > 0;
}

// Ready to swap? True when the bundle has no C modules, or all of them are
// compiled and cached for this exact bundle.
function nativePreviewReady(src) {
  return !bundleHasC(src) || nativePreviewCache.has(src);
}

// Send a bundle's compiled native modules to the worker (before its swap).
function sendNativeModules(src) {
  const modules = nativePreviewCache.get(src);
  if (modules && worker) send({ type: "native", modules });
}

// Compile the C modules of `src` for the preview (cached, per module). On
// success, retrigger the swap if `src` is still what the editor wants.
function ensureNativePreview(src) {
  if (nativePreviewCache.has(src) || nativePreviewStatus.get(src) === "building") return;
  nativePreviewStatus.set(src, "building");
  const token = ++nativePreviewSeq;
  updateFileHint();
  buildPreview(parseBundle(src), {
    onStatus: (note) => {
      if (nativePreviewStatus.get(src) === "building") {
        nativePreviewNote = note;
        updateFileHint();
      }
    },
  })
    .then((result) => {
      if (result == null) return; // no C modules after all
      if (result.status === "ready") {
        nativePreviewCache.set(src, result.modules);
        nativePreviewStatus.delete(src);
        // If this is still the desired source, drive the swap now.
        if (src === desiredSrc && !previewUnavailable) {
          requestSwap(src, { trackDesired: false });
        }
      } else if (result.status === "failed") {
        nativePreviewStatus.set(src, "failed");
        for (const d of result.diagnostics || []) {
          logConsole(
            `✗ ${d.file ?? "native preview"}:${d.line ?? "?"}: ${d.severity ?? "error"}: ${d.message}`,
            "err"
          );
        }
        if (result.rawOutput) logConsole(result.rawOutput, "err");
        const first = (result.diagnostics || []).find((d) => d.severity !== "warning") ||
          (result.diagnostics || [])[0];
        if (src === editorSrc) {
          showDiagnosticFor(src, "compile", first?.line ?? 1, first?.message || "native module failed to compile", first?.file);
          desiredPending = false;
        }
      } else if (result.status === "unavailable") {
        nativePreviewStatus.set(src, "unavailable");
        if (nativePreviewNote !== result.reason) logConsole(`native preview: ${result.reason}`, "err");
      }
      nativePreviewNote = null;
      updateFileHint();
      renderRunState();
    })
    .catch((err) => {
      nativePreviewStatus.set(src, "failed");
      logConsole(`native preview error: ${err?.message || err}`, "err");
      updateFileHint();
    });
}

let nativePreviewNote = null;

function requestSwap(src, { trackDesired = true } = {}) {
  if (trackDesired) noteEditorSource(src);
  if (!src.trim()) {
    desiredPending = false;
    renderRunState();
    return;
  }
  if (workerReady && src === runningSrc && swapSrcById.size === 0) {
    desiredPending = resetIds.size > 0;
    renderRunState();
    return null;
  }
  if ([...swapSrcById.values()].at(-1) === src) {
    desiredPending = true;
    renderRunState();
    return null;
  }
  if (src !== runningSrc) desiredPending = true;
  // A bundle with C modules can't run until they're compiled for the preview.
  // Kick that off (cached) and hold the swap; ensureNativePreview retriggers
  // requestSwap when the modules are ready. A failed compile shows a
  // diagnostic and never swaps, so the last good app stays on screen.
  if (bundleHasC(src) && !nativePreviewReady(src)) {
    if (nativePreviewStatus.get(src) !== "failed") ensureNativePreview(src);
    desiredPending = nativePreviewStatus.get(src) !== "failed";
    renderRunState();
    return null;
  }
  renderRunState();
  if (!worker) {
    return spawnWorker(src);
  }
  sendNativeModules(src); // no-op when the bundle has no C modules
  const id = ++operationSeq;
  swapSrcById.set(id, src);
  clearTimeout(stabilityTimer);
  try {
    send({ type: "swap", src, id });
  } catch (err) {
    swapSrcById.delete(id);
    failWorkerBoot(`could not send code to the badge simulator: ${err?.message || err}`);
    return null;
  }
  return id;
}

function armRunningStability() {
  clearTimeout(stabilityTimer);
  stabilityTimer = null;
  if (!workerReady || runningSrc == null || pendingOperationCount() > 0) return;
  const src = runningSrc;
  const generation = runningGeneration;
  stabilityTimer = setTimeout(() => {
    stabilityTimer = null;
    if (
      !workerReady ||
      pendingOperationCount() > 0 ||
      runningSrc !== src ||
      runningGeneration !== generation
    ) return;
    const old = stableSources.indexOf(src);
    if (old >= 0) stableSources.splice(old, 1);
    stableSources.push(src);
    while (stableSources.length > 2) stableSources.shift();
  }, STABILITY_MS);
}

function noteAcceptedSource(src, generation) {
  runningSrc = src;
  runningGeneration = generation ?? null;
  lastGoodSrc = src;
  armRunningStability();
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
  runningSrc = null;
  runningGeneration = null;
  recoveryFallbackId = null;
  pongPending = false;
  clearTimeout(bootTimer);
  clearTimeout(stabilityTimer);
  const previousWorker = worker;
  worker = null;
  if (previousWorker) {
    previousWorker.onmessage = null; // a dead worker's queued messages must not land
    previousWorker.onerror = null;
    previousWorker.onmessageerror = null;
    previousWorker.terminate();
  }
  swapSrcById.clear();
  resetIds.clear();
  clearTimeout(captureTimer); // don't snapshot a badge that is mid-reboot
  renderRunState();

  let spawned = null;
  let initialSwapId = null;
  try {
    // transferControlToOffscreen is once-per-element: rebuild the canvas node.
    const old = $("#screen");
    const canvas = old.cloneNode(false);
    old.replaceWith(canvas);

    const BUILD = typeof __BUILD_ID__ === "string" ? __BUILD_ID__ : "dev";
    spawned = new Worker(new URL(`./sim-worker.js?b=${BUILD}`, import.meta.url), {
      type: "module",
    });
    worker = spawned;
    renderRunState();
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

    if (src) initialSwapId = requestSwap(src, { trackDesired: false });
    // requestSwap contains synchronous postMessage failures itself.
    if (worker !== spawned) return null;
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
    return initialSwapId;
  } catch (err) {
    if (worker === spawned && spawned) {
      spawned.onmessage = null;
      spawned.onerror = null;
      spawned.onmessageerror = null;
    }
    failWorkerBoot(`could not start the badge simulator: ${err?.message || err}`);
    return null;
  }
}

function failWorkerBoot(message) {
  clearTimeout(bootTimer);
  workerReady = false;
  runningSrc = null;
  runningGeneration = null;
  desiredPending = false;
  retryDesiredOnRecovery = false;
  recoveryRejectedSrc = null;
  recoveryFallbackId = null;
  pongPending = false;
  swapSrcById.clear();
  resetIds.clear();
  if (worker) {
    worker.onmessage = null;
    worker.onerror = null;
    worker.onmessageerror = null;
    worker.terminate();
    worker = null;
  }
  bootStatus("badge failed to boot — see console panel", true);
  logConsole(message, "err");
  renderRunState();
}

function recoverWorker(
  message,
  {
    failedSrc = null,
    sourceFailed = false,
    failedFallback = false,
    preserveRejected = false,
  } = {},
) {
  const fallback = sourceFailed ? fallbackAfterSourceFailure(failedSrc) : lastGoodSrc;
  const source = selectRecoverySource({
    stableFallback: fallback,
    failedFallback,
    sourceFailed,
    failedSrc,
    desiredSrc,
    rejectedSrc: recoveryRejectedSrc,
  });

  const now = Date.now();
  // Count the whole recovery episode, not just repetitions of one source. A
  // broken desired source and a broken fallback can otherwise alternate forever.
  if (now - lastRecoveryAt < 60000) {
    consecutiveRecoveries++;
  } else {
    consecutiveRecoveries = 1;
  }
  lastRecoverySrc = source;
  lastRecoveryAt = now;

  logConsole(message, "err");
  if (consecutiveRecoveries > 3) {
    retryDesiredOnRecovery = false;
    failWorkerBoot("badge repeatedly crashed while recovering; edit the code or press reset to retry");
    return;
  }

  retryDesiredOnRecovery = Boolean(source);
  if (!preserveRejected) recoveryRejectedSrc = failedSrc;
  desiredPending = Boolean(source);
  recoveryFallbackId = null;
  const fallbackId = spawnWorker(source);
  if (worker && fallbackId != null) {
    recoveryFallbackId = fallbackId;
  } else if (!source) {
    recoveryRejectedSrc = null;
  }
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
      renderRunState();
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
      const wasRecoveryFallback =
        recoveryFallbackId != null && msg.id === recoveryFallbackId;
      swapSrcById.delete(msg.id);
      if (wasRecoveryFallback) {
        recoveryFallbackId = null;
      }
      if (msg.ok && sent !== undefined) {
        noteAcceptedSource(sent, msg.generation);
        if (sent === desiredSrc && sent !== lastRecoverySrc) {
          consecutiveRecoveries = 0;
          lastRecoverySrc = null;
          lastRecoveryAt = 0;
        }
        const isVisibleSource =
          !previewUnavailable &&
          sent === editorSrc &&
          pendingOperationCount() === 0;
        if (isVisibleSource) {
          desiredPending = false;
          // Keep a delayed-crash diagnostic pinned when recovery retries the
          // same source. A genuinely new accepted edit clears it.
          if (runtimeFailedSrc !== sent) {
            runtimeFailedSrc = null;
            clearDiagnostic();
          }
          // Thumbnail: snapshot the screen once the app has ~3 s of life in
          // it. The key/hash ride along and come back with the frame, so a
          // capture that outlives a script switch can't be filed under the
          // wrong card (the worker answers in message order; by receipt time
          // a mismatched tag or a stale badge means "drop it").
          scheduleCapture(sent);
        }
        if (retryDesiredOnRecovery) {
          retryDesiredOnRecovery = false;
          const retry = desiredSrc;
          const rejected = recoveryRejectedSrc;
          recoveryRejectedSrc = null;
          const alreadyQueued = [...swapSrcById.values()].at(-1) === retry;
          if (
            !previewUnavailable &&
            retry?.trim() &&
            retry !== sent &&
            retry !== rejected &&
            !alreadyQueued
          ) {
            desiredPending = true;
            requestSwap(retry, { trackDesired: false });
          } else if (!alreadyQueued && retry !== runningSrc) {
            desiredPending = false;
          }
        }
      } else if (!msg.ok && sent !== undefined) {
        if (wasRecoveryFallback) {
          recoverWorker("✗ recovery source failed — trying older stable code", {
            failedSrc: sent,
            sourceFailed: true,
            failedFallback: true,
            preserveRejected: true,
          });
          renderRunState();
          break;
        }
        // A result for an edit that has already been superseded must not turn
        // the newer edit into a failure. Its immediate change hook already
        // left the newer source in the pending state.
        if (
          !previewUnavailable &&
          sent === desiredSrc &&
          sent === editorSrc &&
          pendingOperationCount() === 0
        ) {
          desiredPending = false;
        }
        armRunningStability();
      }
      renderRunState();
      break;
    }
    case "captured": {
      if (!msg.bitmap) break;
      const tag = msg.id;
      const currentHash = previews.hashSrc(getBundle());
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
      if (msg.kind === "swap") {
        const failedSrc = swapSrcById.get(msg.id);
        const latestSwapId = [...swapSrcById.keys()].at(-1);
        // The Worker tags probe/compile errors with their swap id. Ignore a
        // diagnostic whose source has already been replaced in the editor.
        if (
          msg.id === latestSwapId &&
          failedSrc !== undefined &&
          failedSrc === desiredSrc &&
          failedSrc === editorSrc
        ) {
          showDiagnosticFor(failedSrc, "swap", msg.line, msg.message, msg.file);
          desiredPending = false;
          renderRunState();
        }
        break;
      }
      if (msg.kind === "reset") {
        if (!resetIds.has(msg.id)) break;
        // A failed fresh-instance probe leaves the old instance, and therefore
        // the same source text, running. Surface the error without claiming the
        // preview contains an older edit.
        showDiagnosticFor(runningSrc, "reset", msg.line, msg.message, msg.file);
        renderRunState();
        break;
      }
      if (msg.kind === "fatal") {
        const ownsRunningSource =
          msg.generation != null && msg.generation === runningGeneration;
        const failedSrc = ownsRunningSource ? runningSrc : null;
        runtimeFailedSrc = failedSrc;
        recoverWorker(`✗ badge OS crashed: ${msg.message} — recovering`, {
          failedSrc,
          sourceFailed: ownsRunningSource,
        });
        break;
      }
      if (msg.kind === "crash") {
        // Stop/handler events from the previous app can finish after a newer
        // source is accepted. Its generation keeps that late exception from
        // invalidating or annotating the program now on screen.
        if (msg.generation != null && msg.generation !== runningGeneration) break;
        const ownsRunningSource =
          msg.generation != null && msg.generation === runningGeneration;
        const failedSrc = runningSrc;
        runtimeFailedSrc = ownsRunningSource ? failedSrc : null;
        if (ownsRunningSource) {
          showDiagnosticFor(failedSrc, "crash", msg.line, msg.message, msg.file);
        }
        recoverWorker(`✗ ${msg.message} — rebooting with stable code`, {
          failedSrc: ownsRunningSource ? failedSrc : null,
          sourceFailed: ownsRunningSource,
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
      if (!resetIds.delete(msg.id)) break;
      if (msg.ok) {
        noteAcceptedSource(runningSrc, msg.generation);
        if (diagnosticKind === "reset") clearDiagnostic();
      } else {
        logConsole("✗ could not reset the running app", "err");
        armRunningStability();
      }
      if (
        pendingOperationCount() === 0 &&
        !previewUnavailable &&
        runningSrc === editorSrc
      ) desiredPending = false;
      renderRunState();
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
        // Swaps and resets run synchronously in the worker. Attribute a timeout
        // to the oldest queued operation; only blame the accepted app when no
        // operation was blocking its event loop.
        const failedOperation = findOldestPendingOperation(
          swapSrcById,
          resetIds,
          runningSrc,
        );
        const acceptedSourceFailed = failedOperation === null;
        const failedSrc = acceptedSourceFailed ? runningSrc : failedOperation.src;
        const failedFallback =
          failedOperation?.type === "swap" &&
          recoveryFallbackId != null &&
          failedOperation.id === recoveryFallbackId;
        if (acceptedSourceFailed || (failedOperation?.type === "swap" && !failedFallback)) {
          runtimeFailedSrc = failedSrc;
        }
        recoverWorker("⟳ badge stopped responding (infinite loop?) — rebooting", {
          failedSrc,
          sourceFailed: acceptedSourceFailed || failedFallback,
          failedFallback,
          preserveRejected: failedFallback,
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

function renderRunState() {
  const dot = $("#run-dot");
  const bar = $("#run-status");
  const text = $("#run-status-text");
  if (!dot || !bar || !text) return;

  const state = classifyPreviewState({
    previewUnavailable,
    desiredPending,
    workerPresent: Boolean(worker),
    workerReady,
    editorSrc,
    runningSrc,
    pendingOperations: pendingOperationCount(),
  });
  const current = state === "current";
  const pending = state === "pending";
  const persistent = state === "stale";

  isStale = !current;
  dot.classList.toggle("pending", pending);
  dot.classList.toggle("stale", persistent);
  $("#editor-pane")?.classList.toggle("stale", persistent);

  if (current) {
    dot.title = "Preview is running this program";
    bar.hidden = true;
  } else if (pending) {
    dot.title = "Updating preview…";
    // A 200 ms typing debounce should not move the whole editor up and down.
    // Persistent failures get the explanatory bar; ordinary pending work only
    // changes the compact toolbar dot.
    bar.hidden = true;
  } else {
    const message = previewUnavailable
      ? runningSrc !== null
        ? "Preview still shows the previous program"
        : "Preview unavailable for compiled apps"
      : !worker
        ? "Preview stopped — press reset to retry"
        : runningSrc !== null
          ? "Not running this edit — showing the last working version"
          : "This program isn’t running yet";
    dot.title = message;
    dot.setAttribute("aria-label", message);
    text.textContent = message;
    bar.hidden = false;
  }

  if (current || pending) dot.setAttribute("aria-label", dot.title);
}

// ---------------------------------------------------------------------------
// File tabs — the project's files across the top of the editor
// ---------------------------------------------------------------------------
// app.py is always first and undeletable. A C module tab shows its build
// product ("native/fastcode.c → fastcode.mpy"); the hint bar under the tabs
// explains what the active file is for. Tabs only appear once a project has
// more than one file, so the single-file experience is untouched.

function fileLabel(name) {
  return name.startsWith("native/") ? name.slice("native/".length) : name;
}

function renderTabs() {
  const bar = $("#file-tabs");
  if (!bar) return;
  const names = listFiles(project.files);
  // The bar is also the "Add file" entry point, so it shows even for a
  // single-file project — except for read-only buffers (compiled apps),
  // which can't grow files.
  bar.hidden = project.editable === false && names.length === 1;
  bar.textContent = "";
  if (bar.hidden) {
    updateFileHint();
    return;
  }
  for (const name of names) {
    const tab = document.createElement("button");
    tab.type = "button";
    tab.className = "file-tab";
    tab.dataset.file = name;
    tab.classList.toggle("active", name === project.active);
    const isC = languageForFile(name) === "c";
    const cMod = /^native\/([^/]+)\.c$/.exec(name);
    tab.title = cMod
      ? `${name} — compiles to ${cMod[1]}.mpy; the badge imports it as “import ${cMod[1]}”`
      : name === MAIN_FILE
        ? "the app entry point"
        : name;
    if (diagnosticFile === name && diagnosticSrc === editorSrc) {
      tab.classList.add("has-error");
    }
    const label = document.createElement("span");
    label.textContent = fileLabel(name);
    if (isC) label.className = "file-tab-c";
    tab.appendChild(label);
    tab.addEventListener("click", () => switchFile(name));
    if (name !== MAIN_FILE && project.editable !== false) {
      const close = document.createElement("span");
      close.className = "file-tab-close";
      close.textContent = "✕";
      close.title = `remove ${name} from the project`;
      close.setAttribute("role", "button");
      close.addEventListener("click", (ev) => {
        ev.stopPropagation();
        removeFile(name);
      });
      tab.appendChild(close);
    }
    bar.appendChild(tab);
  }
  if (project.editable !== false) bar.appendChild(makeAddButton());
  updateFileHint();
}

function makeAddButton() {
  const wrap = document.createElement("div");
  wrap.className = "file-add";
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "file-tab file-add-btn";
  btn.title = "add a file to this project";
  btn.setAttribute("aria-label", "add a file");
  btn.textContent = "＋";
  const menu = document.createElement("div");
  menu.className = "file-add-menu";
  menu.hidden = true;
  const addItem = (label, hint, onPick) => {
    const item = document.createElement("button");
    item.type = "button";
    item.innerHTML = `${label}<span class="file-add-hint">${hint}</span>`;
    item.addEventListener("click", () => {
      menu.hidden = true;
      onPick();
    });
    menu.appendChild(item);
  };
  addItem("C module", "native code, compiled for the badge's ESP32-S3", () =>
    promptNewModule("c")
  );
  addItem("Python module", "import it from app.py", () => promptNewModule("py"));
  btn.addEventListener("click", (ev) => {
    ev.stopPropagation();
    menu.hidden = !menu.hidden;
  });
  document.addEventListener("pointerdown", (ev) => {
    if (!menu.hidden && !wrap.contains(ev.target)) menu.hidden = true;
  });
  wrap.append(btn, menu);
  return wrap;
}

function promptNewModule(kind) {
  const what = kind === "c" ? "C module" : "Python module";
  const name = prompt(
    `Name for the new ${what}?\n\nLowercase letters, digits and _ — it becomes ` +
      `“import <name>” in your Python code.`,
    kind === "c" ? "fastcode" : "helpers"
  );
  if (name == null) return;
  const trimmed = name.trim();
  const err = moduleNameError(trimmed);
  if (err) {
    alert(err);
    return;
  }
  // The app's folder isn't importable on the badge by default; give app.py
  // the sys.path shim so "import <module>" works there too.
  project.files[MAIN_FILE] = ensureImportShim(project.files[MAIN_FILE] ?? "");
  if (kind === "c") {
    const cPath = `native/${trimmed}.c`;
    if (project.files[cPath]) return alert(`${cPath} already exists`);
    if (`${trimmed}.py` in project.files) {
      return alert(`a Python module named ${trimmed} already exists — pick another name`);
    }
    // Just the C: it runs as real compiled code in the preview and on the
    // badge. No Python twin to keep in sync.
    project.files[cPath] = cModuleTemplate(trimmed);
    projectStructureChanged(cPath);
  } else {
    const pyPath = `${trimmed}.py`;
    if (project.files[pyPath]) return alert(`${pyPath} already exists`);
    if (`native/${trimmed}.c` in project.files) {
      return alert(`a C module named ${trimmed} already exists — pick another name`);
    }
    project.files[pyPath] =
      `# ${pyPath} — import it from app.py:  import ${trimmed}\n\n`;
    projectStructureChanged(pyPath);
  }
}

function removeFile(name) {
  if (name === MAIN_FILE || !(name in project.files)) return;
  if (!confirm(`Remove ${name} from this project?`)) return;
  delete project.files[name];
  projectStructureChanged(project.active === name ? MAIN_FILE : project.active);
}

// A file was added or removed: reflect it everywhere an edit would be.
function projectStructureChanged(showFile) {
  project.active = showFile in project.files ? showFile : MAIN_FILE;
  renderTabs();
  const bundle = getBundle();
  library?.onCodeChanged(bundle);
  replaceDoc(editor, project.files[project.active], {
    lang: languageForFile(project.active),
    notify: false,
  });
  restoreDiagnosticForActiveFile();
  noteEditorSource(bundle);
  requestSwap(bundle, { trackDesired: false });
}

function switchFile(name) {
  if (!(name in project.files) || name === project.active) return;
  project.active = name;
  renderTabs();
  replaceDoc(editor, project.files[name], {
    lang: languageForFile(name),
    notify: false,
  });
  restoreDiagnosticForActiveFile();
}

function restoreDiagnosticForActiveFile() {
  if (!editor) return;
  if (
    diagnosticFile === project.active &&
    diagnosticSrc === editorSrc &&
    diagnosticMessage != null
  ) {
    showRuntimeError(editor, diagnosticLine ?? 1, diagnosticMessage);
  } else {
    clearRuntimeError(editor);
  }
}

// ---------------------------------------------------------------------------
// Native build state — the project's C modules and their compiled .mpy
// ---------------------------------------------------------------------------
// Recomputed (debounced) on every project change: cached and prebuilt
// artifacts are found automatically; actually invoking a compiler is always
// an explicit Build click. The badge write paths consume nativeBuild.
let nativeBuild = { status: "none" }; // none|checking|unbuilt|building|built|failed|unavailable
let nativeBuildSeq = 0;
let nativeBuildTimer = null;

function scheduleNativeBuildCheck(bundle) {
  clearTimeout(nativeBuildTimer);
  nativeBuildTimer = setTimeout(() => refreshNativeBuild(bundle), 600);
}

async function refreshNativeBuild(bundle) {
  const token = ++nativeBuildSeq;
  const files = parseBundle(bundle);
  if (!cModules(files).length) {
    nativeBuild = { status: "none" };
    updateFileHint();
    return;
  }
  nativeBuild = { status: "checking" };
  updateFileHint();
  const result = await buildProject(files, { allowEndpoint: false });
  if (token !== nativeBuildSeq) return;
  nativeBuild = result || { status: "none" };
  updateFileHint();
}

async function runNativeBuild() {
  const bundle = getBundle();
  const files = parseBundle(bundle);
  if (!cModules(files).length) return;
  const token = ++nativeBuildSeq;
  nativeBuild = { status: "building", note: "starting…" };
  updateFileHint();
  const result = await buildProject(files, {
    force: false,
    onStatus: (note) => {
      if (token === nativeBuildSeq && nativeBuild.status === "building") {
        nativeBuild.note = note;
        updateFileHint();
      }
    },
  });
  if (token !== nativeBuildSeq) return;
  nativeBuild = result;
  updateFileHint();
  if (result.status === "built") {
    const names = Object.keys(result.artifacts).join(", ");
    logConsole(`✓ native build: ${names} (${result.source})`, "out");
  } else if (result.status === "failed") {
    for (const d of result.diagnostics) {
      logConsole(
        `✗ ${d.file ?? "native build"}:${d.line ?? "?"}: ${d.severity ?? "error"}: ${d.message}`,
        "err"
      );
    }
    if (result.rawOutput) logConsole(result.rawOutput, "err");
    const first = result.diagnostics.find((d) => d.severity !== "warning") ||
      result.diagnostics[0];
    if (first && first.file) {
      showDiagnosticFor(getBundle(), "compile", first.line, first.message, first.file);
    }
  } else if (result.status === "unavailable") {
    logConsole(`✗ native build: ${result.reason}`, "err");
  }
}

// The badge-ready artifact list, or null when the project's C modules aren't
// built (callers show their own guidance).
function nativeArtifactsForInstall() {
  const files = parseBundle(getBundle());
  if (!cModules(files).length) return { needed: false, files: [] };
  if (nativeBuild.status === "built" && nativeBuild.artifacts) {
    return { needed: true, files: artifactFiles(nativeBuild.artifacts) };
  }
  return { needed: true, files: null };
}

// The explanatory line under the tabs whenever the project has C modules:
// what the active file becomes, where it runs, and the build state.
function updateFileHint() {
  const hint = $("#file-hint");
  if (!hint) return;
  const files = project.files;
  const mods = cModules(files);
  const cMod = /^native\/([^/]+)\.c$/.exec(project.active);
  if (!cMod && !mods.length) {
    hint.hidden = true;
    return;
  }

  let explain = "";
  if (cMod) {
    const name = cMod[1];
    explain =
      `C module: this <b>same C</b> runs in the preview (compiled to WebAssembly) ` +
      `and on the badge (<code>import ${name}</code>, a native <b>${name}.mpy</b>). `;
    // The live preview-compile status (what the user sees run as they type).
    const ps = nativePreviewStatus.get(editorSrc);
    if (ps === "building") {
      explain += `<span class="build-busy">${nativePreviewNote || "compiling for preview…"}</span> `;
    } else if (ps === "failed") {
      explain += `<span class="build-err">✗ doesn't compile — see the marked line</span> `;
    } else if (ps === "unavailable") {
      explain += `<span class="build-err">in-browser preview compiler not enabled here</span> `;
    } else if (nativePreviewCache.has(editorSrc)) {
      explain += `<span class="build-ok">✓ running in the preview</span> `;
    }
  }

  // Badge build status (the "build for badge" / flash path).
  let buildHtml = "";
  const s = nativeBuild.status;
  if (s === "built") {
    const src = nativeBuild.source === "cache" ? "cached" : nativeBuild.source;
    buildHtml = `<span class="build-ok">✓ built for badge (${src})</span>`;
  } else if (s === "building" || s === "checking") {
    buildHtml = `<span class="build-busy">${s === "building" ? (nativeBuild.note || "building for badge…") : "checking…"}</span>`;
  } else if (s === "failed") {
    buildHtml = `<span class="build-err">✗ badge build failed — see the console</span> <button id="btn-native-build" class="tbtn build-btn">retry</button>`;
  } else if (s === "unavailable") {
    buildHtml = `<span class="build-err">no badge compiler reachable</span> <button id="btn-native-build" class="tbtn build-btn">retry</button>`;
  } else if (mods.length) {
    buildHtml = `<span class="build-todo">not built for badge yet</span> <button id="btn-native-build" class="tbtn build-btn">build for badge</button>`;
  }

  hint.innerHTML = explain + buildHtml;
  hint.hidden = false;
  $("#btn-native-build")?.addEventListener("click", () => void runNativeBuild());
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
    pauseBtn.setAttribute("aria-label", paused ? "Resume preview" : "Pause preview");
    send({ type: "clock", paused });
    $("#btn-step").disabled = !paused;
  });
  $("#btn-step").addEventListener("click", () => send({ type: "step", ms: 50 }));
  $("#btn-reset").addEventListener("click", () => {
    consecutiveRecoveries = 0;
    lastRecoverySrc = null;
    lastRecoveryAt = 0;
    if (worker && runningSrc !== null) {
      const id = ++operationSeq;
      resetIds.add(id);
      clearTimeout(stabilityTimer);
      renderRunState();
      try {
        send({ type: "reset", id });
      } catch (err) {
        resetIds.delete(id);
        failWorkerBoot(`could not reset the badge simulator: ${err?.message || err}`);
      }
    } else {
      const retry = desiredSrc?.trim() ? desiredSrc : lastGoodSrc;
      desiredPending = Boolean(retry);
      spawnWorker(retry);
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
    const multiple = Math.pow(10, parseFloat(speed.value));
    const label = `${multiple.toFixed(multiple < 1 ? 2 : 1)}×`;
    speed.style.background =
      `linear-gradient(to right, var(--accent) 0 ${pct}%, #2a2a2a ${pct}% 100%)`;
    speed.setAttribute("aria-valuetext", `${label} badge time`);
    $("#speed-label").textContent = label;
  };
  paintSpeed();
  speed.addEventListener("input", () => {
    paintSpeed();
    const s = Math.pow(10, parseFloat(speed.value));
    currentSpeed = s;
    send({ type: "clock", speed: s });
  });
}

// ---------------------------------------------------------------------------
// Sensors: the tilt pad + the "use device motion" toggle
// ---------------------------------------------------------------------------
function bindSensors() {
  const pad = $("#tilt-pad");
  const dot = $("#tilt-dot");
  if (pad && dot) sensors.bindPad(pad, dot);

  const btn = $("#btn-devmotion");
  if (!btn) return;
  if (!sensors.supported) {
    btn.hidden = true;
    return;
  }
  btn.hidden = false;
  const paint = () => {
    const on = sensors.deviceOn();
    btn.classList.toggle("on", on);
    btn.title = on
      ? "using this device's motion sensors — tap to stop"
      : "tilt the badge by tilting this device";
    btn.setAttribute("aria-pressed", String(on));
  };
  paint();
  btn.addEventListener("click", async () => {
    if (sensors.deviceOn()) {
      sensors.disableDevice();
    } else {
      try {
        const granted = await sensors.enableDevice();
        if (!granted) logConsole("device motion permission was denied", "err");
      } catch (err) {
        logConsole(`device motion unavailable: ${err?.message || err}`, "err");
      }
    }
    paint();
  });
}

// ---------------------------------------------------------------------------
// PWA: offline caching status + the update / cache-compiler controls
// ---------------------------------------------------------------------------
function bindPwa() {
  const pwa = initPwa({});
  const status = $("#pwa-status");
  const cacheBtn = $("#btn-cache-toolchain");
  const updateBtn = $("#btn-check-update");
  if (!pwa.supported) {
    if (status) status.textContent = "(this browser has no service worker — online only)";
    cacheBtn?.setAttribute("disabled", "");
    updateBtn?.setAttribute("disabled", "");
    return;
  }

  const paintToolchain = async () => {
    if (!cacheBtn) return;
    if (await pwa.toolchainCached()) {
      cacheBtn.textContent = "✓ C compiler cached for offline";
      cacheBtn.disabled = true;
    }
  };
  void paintToolchain();

  cacheBtn?.addEventListener("click", async () => {
    cacheBtn.disabled = true;
    cacheBtn.textContent = "caching…";
    const result = await pwa.cacheToolchain(({ done, total, bytes }) => {
      cacheBtn.textContent = `caching… ${done}/${total} (${(bytes / 1e6).toFixed(1)} MB)`;
    });
    if (result.ok) {
      cacheBtn.textContent = `✓ C compiler cached for offline (${(result.bytes / 1e6).toFixed(1)} MB)`;
    } else {
      cacheBtn.textContent = "cache the C compiler for offline (~15 MB)";
      cacheBtn.disabled = false;
      logConsole(`✗ compiler caching failed: ${result.reason}`, "err");
    }
  });

  updateBtn?.addEventListener("click", async () => {
    updateBtn.disabled = true;
    updateBtn.textContent = "checking…";
    const outcome = await pwa.checkForUpdates();
    updateBtn.textContent =
      outcome === "up-to-date"
        ? "✓ up to date"
        : outcome === "update-available"
          ? "update found — see the reload bar"
          : "check for updates";
    setTimeout(() => {
      updateBtn.textContent = "check for updates";
      updateBtn.disabled = false;
    }, 4000);
  });
}

// ---------------------------------------------------------------------------
// Chrome: programs drawer, info window, "new" button
// ---------------------------------------------------------------------------
let drawerReturnFocus = null;

function setDrawer(open) {
  // The drawer defaults closed (1B lands straight in the editor); it isn't a
  // remembered preference, so no persistence — just the live overlay state.
  const drawer = $("#drawer");
  const wasOpen = !drawer.hidden;
  if (open && !wasOpen) {
    drawerReturnFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
  }
  drawer.hidden = !open;
  document.body.classList.toggle("drawer-open", open);
  $("#btn-programs").setAttribute("aria-expanded", String(open));
  $("body > header").inert = open;
  $("#badge-pane").inert = open;
  $("#editor-pane").inert = open || $("#editor-pane").hasAttribute("aria-busy");
  if (open && !wasOpen) {
    $("#gallery-search").focus({ preventScroll: true });
  } else if (!open && wasOpen) {
    const target = drawerReturnFocus?.isConnected ? drawerReturnFocus : $("#btn-programs");
    drawerReturnFocus = null;
    target.focus({ preventScroll: true });
  }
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
  sensors = initSensors({ send });
  buildBadge();
  bindKeyboard();
  bindTransport();
  bindSensors();
  bindPwa();
  const float = initFloat();
  const device = initDevice();
  // Authorizing a badge inside the flash (or on-badge) dialog adds a port
  // without firing a `connect` event — re-derive the pill's state on close.
  $("#flash-dialog").addEventListener("close", () => device.refresh());
  $("#badge-dialog").addEventListener("close", () => device.refresh());
  // The pitch is "the badge redraws as you type", so every explicit route
  // into a document must land the caret in the code. Fine pointers only: on
  // touch, focusing would pop the on-screen keyboard over the badge.
  const focusCode = () => {
    if (matchMedia("(pointer: fine)").matches) editor?.focus();
  };
  bindChrome({
    newSnippet: async () => {
      await library?.switchTo({ kind: "new" });
      focusCode();
    },
  });

  const editorHost = $("#editor");
  const editorPane = $("#editor-pane");
  editorPane.inert = true;
  editorPane.setAttribute("aria-busy", "true");
  editor = createEditor({
    parent: editorHost,
    doc: "",
    // The editor edits ONE project file; everything downstream tracks the
    // whole project as a bundle string.
    onChange: (text, options = {}) => {
      project.files[project.active] = text;
      const bundle = getBundle();
      // A run:false document is an explanatory compiled-app placeholder, not
      // editable source. Keep any same-name source draft storage-neutral.
      if (options.run !== false) library?.onCodeChanged(bundle);
      device.setSourceAvailable(options.run !== false);
      noteEditorSource(bundle, options);
      if (/^native\//.test(project.active)) {
        updateFileHint(); // preview-compile status can change as you type
      }
    },
    onRun: (text) => {
      project.files[project.active] = text;
      const bundle = getBundle();
      if (!bundle.trim()) {
        noteEditorSource(bundle);
        return;
      }
      requestSwap(bundle);
    },
  });
  renderTabs();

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
    setEditable: (editable) => {
      project.editable = editable;
      setEditable(editor, editable);
      renderTabs();
    },
    badge,
    setCode: (bundle, options) => {
      setProjectFromBundle(bundle);
      renderTabs();
      replaceDoc(editor, project.files[project.active], {
        ...options,
        lang: languageForFile(project.active),
      });
    },
    getCode: () => getBundle(),
    onTitle: (name) => {
      document.title = `${name} · Tildagon live badge editor`;
    },
    // Picking a card loads it AND closes the drawer, so the code and badge are
    // immediately front and centre — with the caret already in the code.
    onPicked: () => {
      setDrawer(false);
      focusCode();
    },
    // Reverting hides the revert button under the pointer, which would drop
    // focus on the body; give it to the code instead.
    onReverted: focusCode,
    getNativeArtifacts: nativeArtifactsForInstall,
    onFlashRequest: async (ref) => {
      // Cards are clickable while the first demo is still loading; until
      // library/flash exist there is nothing to flash yet.
      if (!library || !flash) return;
      if (!(await library.switchTo(ref))) return;
      setDrawer(false);
      flash.open();
    },
  });
  editorPane.removeAttribute("aria-busy");
  editorPane.inert = drawerIsOpen();
  // Ready to type on arrival — but never steal a focus the user has already
  // placed somewhere (the guard also skips the drawer's search field).
  if (document.activeElement === document.body) focusCode();

  flash = initFlash({
    getCode: () => getBundle(),
    getName: () => library.currentName(),
    getNativeArtifacts: nativeArtifactsForInstall,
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
      id: { key, hash: previews.hashSrc(getBundle()) },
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
    setCode: (bundle, options) => {
      setProjectFromBundle(bundle);
      renderTabs();
      replaceDoc(editor, project.files[project.active], {
        ...options,
        lang: languageForFile(project.active),
      });
    },
    getCode: () => getBundle(),
    isReady: () => workerReady,
    lastGood: () => lastGoodSrc,
    running: () => runningSrc,
    setDrawer,
    // Multi-file project hooks (QA + tinkering).
    project,
    switchFile,
    getFiles: () => ({ ...project.files }),
  };
}

main().catch((err) => {
  console.error(err);
  failWorkerBoot(String(err?.stack || err));
  bootStatus("editor failed to start — see console panel", true);
});
