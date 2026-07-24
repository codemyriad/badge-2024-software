// sensors.js — feed the badge's IMU (accelerometer + gyroscope) from the best
// source available:
//
//   device    a phone/tablet's real sensors via DeviceMotionEvent — the badge
//             tilts when the device tilts (iOS needs a permission prompt from
//             a user gesture, so this is opt-in via a button)
//   hover     the classic pointer-over-the-badge tilt (transient)
//   pad       a small draggable tilt pad — persistent orientation for
//             desktops, keyboard-nudgeable, with derived rotation rates
//
// Priority while active: device > hover > pad. Whatever wins is sent to the
// sim worker as {type:"imu", ax..gz}: accelerometer in m/s² (badge axes:
// +x = tilted toward its right edge, +y = toward its bottom, +z = face up),
// gyroscope in deg/s, matching the firmware's imu.acc_read()/gyro_read().
//
// The badge hardware (LSM6DS3) has NO magnetometer, so there is no compass
// API to feed; heading changes show up only as z-axis rotation rate.

const G = 9.81;

export function initSensors({ send }) {
  const state = {
    device: null, // latest normalized device reading, or null
    hover: null, // {x, y} while the pointer tilts the badge
    pad: { x: 0, y: 0 }, // persistent desktop orientation
    zSign: 0, // EMA of raw device z, for Android/iOS sign normalization
    lastSent: null,
    lastPad: { x: 0, y: 0, at: 0 },
    padRates: { gx: 0, gy: 0, gz: 0 },
    deviceOn: false,
  };

  const azFor = (x, y) => Math.sqrt(Math.max(0, G * G - x * x - y * y));

  function current() {
    if (state.deviceOn && state.device) return state.device;
    if (state.hover) {
      const { x, y } = state.hover;
      return { ax: x, ay: y, az: azFor(x, y), gx: 0, gy: 0, gz: 0 };
    }
    const { x, y } = state.pad;
    const { gx, gy, gz } = state.padRates;
    return { ax: x, ay: y, az: azFor(x, y), gx, gy, gz };
  }

  let sendTimer = null;
  function push() {
    if (sendTimer) return;
    sendTimer = setTimeout(() => {
      sendTimer = null;
      const reading = current();
      const last = state.lastSent;
      if (
        last &&
        Object.keys(reading).every((k) => Math.abs(reading[k] - last[k]) < 0.02)
      ) {
        return;
      }
      state.lastSent = reading;
      send({ type: "imu", ...reading });
    }, 33);
  }

  // --- device motion -----------------------------------------------------------

  // Some desktop browsers define DeviceMotionEvent but never fire it; only
  // offer the toggle where motion sensors plausibly exist.
  const supported =
    typeof DeviceMotionEvent !== "undefined" &&
    (navigator.userAgentData?.mobile ||
      /android|iphone|ipad|mobile/i.test(navigator.userAgent) ||
      "ontouchstart" in window);

  function onMotion(ev) {
    const ag = ev.accelerationIncludingGravity;
    if (!ag || ag.x == null) return;
    // Android reports the reaction force (flat on a table: z ≈ +9.8), iOS the
    // gravity vector (z ≈ -9.8). Track a slow EMA of raw z to learn which
    // convention this device uses, assuming it is mostly face-up.
    state.zSign = state.zSign * 0.95 + ag.z * 0.05;
    const s = state.zSign >= 0 ? 1 : -1;
    // Normalized (Android-convention) readings...
    let ax = s * ag.x;
    let ay = s * ag.y;
    const az = s * ag.z;
    // ...rotated for the current screen orientation so "tilt right" always
    // means the right edge of what the user is LOOKING at.
    const angle = (screen.orientation?.angle ?? 0) % 360;
    if (angle === 90) [ax, ay] = [-ay, ax];
    else if (angle === 180) [ax, ay] = [-ax, -ay];
    else if (angle === 270) [ax, ay] = [ay, -ax];
    // Badge axes: +x = right edge down = gravity along screen-right = -ax.
    const badge = { ax: -ax, ay: ay, az };
    const rr = ev.rotationRate;
    let gx = 0, gy = 0, gz = 0;
    if (rr && rr.beta != null) {
      gx = rr.beta ?? 0; // around device x
      gy = rr.gamma ?? 0; // around device y
      gz = rr.alpha ?? 0; // around device z (the "compass spin" axis)
      if (angle === 90) [gx, gy] = [-gy, gx];
      else if (angle === 180) [gx, gy] = [-gx, -gy];
      else if (angle === 270) [gx, gy] = [gy, -gx];
    }
    state.device = { ...badge, gx, gy, gz };
    push();
  }

  async function enableDevice() {
    if (typeof DeviceMotionEvent.requestPermission === "function") {
      // iOS: must be called from a user gesture; throws/denies otherwise.
      const status = await DeviceMotionEvent.requestPermission();
      if (status !== "granted") return false;
    }
    window.addEventListener("devicemotion", onMotion);
    state.deviceOn = true;
    return true;
  }

  function disableDevice() {
    window.removeEventListener("devicemotion", onMotion);
    state.deviceOn = false;
    state.device = null;
    push();
  }

  // --- the desktop tilt pad -------------------------------------------------------

  // Rates for gyro emulation: how fast the pad orientation is changing,
  // converted from Δtilt to deg/s through the small-angle equivalent.
  function noteTilt(x, y) {
    const now = performance.now();
    const dt = Math.max(0.016, (now - state.lastPad.at) / 1000);
    const toDeg = (a) => (Math.asin(Math.max(-1, Math.min(1, a / G))) * 180) / Math.PI;
    state.padRates = {
      gx: (toDeg(y) - toDeg(state.lastPad.y)) / dt,
      gy: (toDeg(x) - toDeg(state.lastPad.x)) / dt,
      gz: 0,
    };
    state.lastPad = { x, y, at: now };
    state.pad = { x, y };
    push();
    // Rates decay once the drag pauses; a still pad is a still badge.
    clearTimeout(noteTilt._decay);
    noteTilt._decay = setTimeout(() => {
      state.padRates = { gx: 0, gy: 0, gz: 0 };
      push();
    }, 120);
  }

  function spin(direction) {
    // A wheel tick over the pad = a brief spin around z (what a compass
    // would notice). ±120 deg/s pulse, decaying like the tilt rates.
    state.padRates = { ...state.padRates, gz: 120 * direction };
    push();
    clearTimeout(spin._decay);
    spin._decay = setTimeout(() => {
      state.padRates = { ...state.padRates, gz: 0 };
      push();
    }, 150);
  }

  function bindPad(pad, dot) {
    const paint = () => {
      const nx = state.pad.x / G;
      const ny = state.pad.y / G;
      dot.style.left = `${50 + nx * 42}%`;
      dot.style.top = `${50 + ny * 42}%`;
      pad.classList.toggle("active", nx !== 0 || ny !== 0);
    };
    paint();

    let dragging = false;
    const apply = (ev) => {
      const r = pad.getBoundingClientRect();
      let nx = ((ev.clientX - r.left) / r.width - 0.5) * 2;
      let ny = ((ev.clientY - r.top) / r.height - 0.5) * 2;
      const len = Math.hypot(nx, ny);
      if (len > 1) {
        nx /= len;
        ny /= len;
      }
      noteTilt(nx * G, ny * G);
      paint();
    };
    pad.addEventListener("pointerdown", (ev) => {
      ev.preventDefault();
      dragging = true;
      pad.setPointerCapture(ev.pointerId);
      apply(ev);
    });
    pad.addEventListener("pointermove", (ev) => dragging && apply(ev));
    const stop = () => (dragging = false);
    pad.addEventListener("pointerup", stop);
    pad.addEventListener("pointercancel", stop);
    pad.addEventListener("dblclick", () => {
      noteTilt(0, 0);
      paint();
    });
    pad.addEventListener("wheel", (ev) => {
      ev.preventDefault();
      spin(ev.deltaY > 0 ? 1 : -1);
    }, { passive: false });
    // Keyboard: arrows nudge, Home levels out.
    pad.addEventListener("keydown", (ev) => {
      const step = G / 8;
      let { x, y } = state.pad;
      if (ev.key === "ArrowLeft") x -= step;
      else if (ev.key === "ArrowRight") x += step;
      else if (ev.key === "ArrowUp") y -= step;
      else if (ev.key === "ArrowDown") y += step;
      else if (ev.key === "Home") x = y = 0;
      else return;
      ev.preventDefault();
      ev.stopPropagation();
      const len = Math.hypot(x / G, y / G);
      if (len > 1) {
        x /= len;
        y /= len;
      }
      noteTilt(x, y);
      paint();
    });
    return { paint };
  }

  return {
    supported,
    // Pointer-over-badge tilt routes through here so sources can be merged.
    setHover(x, y) {
      state.hover = x == null ? null : { x, y };
      push();
    },
    deviceOn: () => state.deviceOn,
    enableDevice,
    disableDevice,
    bindPad,
    current, // QA hook
  };
}
