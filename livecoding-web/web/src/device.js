// device.js — the top-bar "device status" pill: a persistent, ambient signal
// of whether a Tildagon badge is reachable over WebSerial.
//
// It deliberately does NOT hold the port open — flash.js opens/negotiates the
// serial connection on demand (WebSerial allows only one open handle per
// port, so an always-open pill would lock flashing out). Instead the pill
// tracks *presence*:
//   - navigator.serial.getPorts() on load (ports this origin may talk to),
//   - the serial `connect` / `disconnect` events (live plug / unplug),
//   - a refresh() the page calls after the flash dialog closes (a first-time
//     authorization there adds a port without firing a connect event).
//
// getPorts() can list an authorized-but-currently-unplugged badge, so a fresh
// load is optimistic; a `disconnect` corrects it the moment the badge leaves.
//
// The pill also gates the amber "Flash to badge" button: flashing needs both
// WebSerial and source for the current program. When both are available the
// button stays enabled while disconnected; clicking it is how you connect.

import { serialSupported, requestBadgePort } from "./serial.js";

const $ = (sel) => document.querySelector(sel);

// The badge's own USB descriptor (see serial.js BADGE_FILTERS). We only count
// the running badge here, not 0x303a (the S3 in bootloader mode).
const BADGE_VID = 0x16d0;
const BADGE_PID = 0x120e;

function isBadgePort(port) {
  const info = port?.getInfo?.() || {};
  return info.usbVendorId === BADGE_VID && info.usbProductId === BADGE_PID;
}

export function initDevice() {
  const pill = $("#device-pill");
  const dot = $("#device-dot");
  const text = $("#device-text");
  const flashBtn = $("#btn-flash");
  const mock = new URLSearchParams(location.search).has("mockserial");
  const supported = serialSupported() || mock;

  const state = { connected: mock, sourceAvailable: true };

  function render() {
    if (!supported) {
      pill.classList.remove("connected", "can-connect");
      text.textContent = "Flashing needs Chrome/Edge";
      pill.title =
        "WebSerial isn't available in this browser — flashing needs Chrome or " +
        "Edge on a computer. Everything else here works fine.";
      flashBtn.disabled = true;
      flashBtn.title =
        "Flashing needs WebSerial (Chrome or Edge on a computer).";
      return;
    }
    flashBtn.disabled = !state.sourceAvailable;
    flashBtn.title = state.sourceAvailable
      ? "write this program to a hexpansion EEPROM over USB"
      : "this compiled app has no source code to flash";
    if (state.connected) {
      pill.classList.add("connected");
      pill.classList.remove("can-connect");
      text.textContent = mock ? "mock badge" : "Tildagon badge";
      pill.title = "a badge is connected — ready to flash";
    } else {
      pill.classList.remove("connected");
      pill.classList.add("can-connect");
      text.textContent = "No badge connected";
      pill.title = "click to choose a badge, or just hit Flash to badge";
    }
  }

  async function refresh() {
    if (!supported || mock) return render();
    try {
      const ports = await navigator.serial.getPorts();
      state.connected = ports.some(isBadgePort);
    } catch {
      /* getPorts can reject in locked-down contexts — leave the last state */
    }
    render();
  }

  if (supported && !mock) {
    // Live plug / unplug of any authorized device.
    navigator.serial.addEventListener("connect", (ev) => {
      if (isBadgePort(ev.target)) {
        state.connected = true;
        render();
      }
    });
    navigator.serial.addEventListener("disconnect", (ev) => {
      // Re-derive from the surviving ports so a second badge keeps us green.
      if (isBadgePort(ev.target)) refresh();
    });
    // Clicking the pill while disconnected is a shortcut to the port chooser.
    pill.addEventListener("click", async () => {
      if (state.connected) return;
      try {
        const port = await requestBadgePort();
        if (isBadgePort(port)) {
          state.connected = true;
          render();
        } else {
          refresh();
        }
      } catch {
        /* user dismissed the chooser */
      }
    });
  }

  render();
  refresh();

  return {
    isConnected: () => state.connected,
    refresh,
    // QA hook: force a state without real hardware.
    setConnected(v) {
      state.connected = !!v;
      render();
    },
    setSourceAvailable(available) {
      state.sourceAvailable = Boolean(available);
      render();
    },
  };
}
