// sim-worker.js — the badge lives here.
//
// A module Worker so a runaway edit (accidental `while True:`) can never
// freeze the editor: the page pings us, and if Python starves the worker's
// event loop the page terminates + respawns the whole worker (~2 s reboot,
// last good code reloaded). Inside:
//
//   ctx.wasm   the badge's real C renderer (emfcamp firmware build),
//              instantiated natively with a ~40-line WASI shim
//   Pyodide    runs the official sim fakes + REAL firmware scheduler/eventbus
//   chost      the JS module Python talks to: raw wasm exports, string
//              helpers, canvas blits, LEDs, buttons, IMU, the virtual clock
//
// Frames are painted onto an OffscreenCanvas transferred from the page.

const post = (msg) => self.postMessage(msg);
const progress = (stage) => post({ type: "progress", stage });

// Injected by esbuild --define at build time; busts caches that ignore
// no-store (some proxies, some embedded browsers) whenever dist is rebuilt.
const BUILD = typeof __BUILD_ID__ === "string" ? __BUILD_ID__ : "dev";

// ---------------------------------------------------------------------------
// State shared with the Python side through `chost`
// ---------------------------------------------------------------------------
// pendingDown latches presses shorter than one Python poll interval (30 ms —
// a fast tap or a synthetic click would otherwise vanish between polls).
// imu mirrors the badge's LSM6DS3: accelerometer m/s² + gyroscope deg/s,
// resting face-up (az = +9.81, everything else 0).
const input = {
  buttons: 0,
  pendingDown: 0,
  ax: 0,
  ay: 0,
  imu: { ax: 0, ay: 0, az: 9.81, gx: 0, gy: 0, gz: 0 },
};
// paused = the user's transport pause; suspended = the page is hidden. Either
// one freezes badge time, but they are independent bits so un-hiding the tab
// can't clobber an explicit pause (and vice versa).
const vclock = { vms: 0, last: 0, speed: 1, paused: false, suspended: false };

function nowMs() {
  const n = performance.now();
  if (vclock.last === 0) vclock.last = n;
  if (!vclock.paused && !vclock.suspended) {
    vclock.vms += (n - vclock.last) * vclock.speed;
  }
  vclock.last = n;
  return vclock.vms;
}

// ---------------------------------------------------------------------------
// Badge pace — make the emulator run as SLOW as real hardware
// ---------------------------------------------------------------------------
// A desktop runs this code orders of magnitude faster than the badge's
// 240 MHz ESP32-S3, so an unthrottled emulator says nothing about whether a
// program will feel ok on hardware. When pacing is on, boot.py's patched
// App.run measures where each frame actually went — Python in update(),
// Python in draw(), wasm in ctx render — scales each by "how much slower the
// badge is at that kind of work", and sleeps the difference. Heavy code slows
// the emulated badge down just like it would the real one; the fps readout
// becomes an estimate of hardware fps.
//
// The model mirrors the firmware frame loop (App.run + scheduler._render_task
// share one thread): update runs first, then a 0.05 s sleep that OVERLAPS the
// draw+render work, so
//   T_frame ≈ update·PYSLOW + max(0.05, draw·PYSLOW + render·CTXSLOW + DISPLAY)
//
// The constants are CALIBRATION knobs, not measurements — see
// livecoding-web/web/README.md ("badge pace") for how to tune them against a
// real badge. They can be adjusted live: playground.send({type:"pace", ...}).
const pace = {
  on: false, // the page turns this on; capture/pregen workers stay fast
  pySlow: 45, // MicroPython-on-ESP32-S3 vs Python-in-Pyodide, per second
  ctxSlow: 12, // ctx render on the ESP32 vs ctx.wasm here, per second
  displayMs: 15, // fixed per-frame cost of pushing pixels to the panel
  updS: 0, // this frame's measured seconds, reported by boot.py hooks
  drawS: 0,
  renderS: 0,
};

// ---------------------------------------------------------------------------
// Hidden-tab suspend — a backgrounded editor must not burn CPU
// ---------------------------------------------------------------------------
// Browsers throttle hidden-page timers but NOT dedicated workers, so without
// this the badge would keep updating + rendering at full rate in a forgotten
// tab. Every wakeup of the Python side (asyncio sleeps in App.run, the input
// pump, background tasks) is scheduled through this worker's setTimeout by
// Pyodide's WebLoop, so parking setTimeout parks the whole badge OS: when the
// page reports "hidden" we hold new timer callbacks in a queue (in-flight
// ones fire and quiesce within a frame), and on "visible" we flush the queue
// and badge time resumes where it stopped. onmessage still runs while
// suspended, so the watchdog's pings are answered and swaps still land.
//
// Must be installed before Pyodide is imported: its WebLoop binds the global
// setTimeout at import time.
const realSetTimeout = self.setTimeout.bind(self);
const realClearTimeout = self.clearTimeout.bind(self);
let suspended = false;
let parkedSeq = -2; // fake timer ids, negative: can never collide with real ones
const parked = new Map(); // fakeId -> {cb, args, realId|null}

self.setTimeout = (cb, ms = 0, ...args) => {
  if (!suspended || typeof cb !== "function") {
    return realSetTimeout(cb, ms, ...args);
  }
  const id = parkedSeq--;
  parked.set(id, { cb, args, realId: null });
  return id;
};
self.clearTimeout = (id) => {
  const p = parked.get(id);
  if (p) {
    parked.delete(id);
    if (p.realId !== null) realClearTimeout(p.realId);
    return;
  }
  realClearTimeout(id);
};

function setSuspended(hidden) {
  if (suspended === hidden) return;
  nowMs(); // settle accumulated badge time under the old state
  vclock.suspended = hidden;
  suspended = hidden;
  if (!hidden) {
    // Release parked wakeups in the order they were scheduled. Entries stay
    // in the map until they actually fire so clearTimeout keeps working on
    // fake ids across the flush.
    for (const [id, p] of parked) {
      p.realId = realSetTimeout(
        (...a) => {
          parked.delete(id);
          p.cb(...a);
        },
        0,
        ...p.args,
      );
    }
  }
}

let screenCtx = null; // OffscreenCanvas 2d context
let frameCount = 0;
let generationSeq = 0;
// Python reports probe/reset exceptions through chost, synchronously inside
// these calls. Tag that report with the request that caused it so the page
// never pins an old edit's error onto a newer document.
let activeOperation = null; // { type: "swap" | "reset", id, generation }

// ---------------------------------------------------------------------------
// ctx.wasm — minimal WASI shim (verified: only clock/environ ever called)
// ---------------------------------------------------------------------------
async function loadCtxWasm() {
  const resp = await fetchOk("./ctx.wasm");
  const bytes = await resp.arrayBuffer();

  let memory = null;
  const dv = () => new DataView(memory.buffer);
  const u8 = () => new Uint8Array(memory.buffer);
  const decoder = new TextDecoder();

  const wasi = {
    environ_sizes_get(countPtr, bufSizePtr) {
      dv().setUint32(countPtr, 0, true);
      dv().setUint32(bufSizePtr, 0, true);
      return 0;
    },
    environ_get() {
      return 0;
    },
    clock_time_get(...args) {
      // (i32 id, i64 precision, ptr out) — precision is a BigInt in browsers;
      // tolerate a legalized 4-arg (i32,i32,i32,i32) form too.
      const ptr = Number(args.length >= 4 ? args[3] : args[2]);
      dv().setBigUint64(ptr, BigInt(Date.now()) * 1000000n, true);
      return 0;
    },
    fd_write(fd, iovs, iovsLen, nwrittenPtr) {
      let written = 0;
      let out = "";
      for (let i = 0; i < iovsLen; i++) {
        const base = dv().getUint32(iovs + i * 8, true);
        const len = dv().getUint32(iovs + i * 8 + 4, true);
        out += decoder.decode(u8().subarray(base, base + len));
        written += len;
      }
      if (out) console.warn("[ctx.wasm]", out);
      dv().setUint32(nwrittenPtr, written, true);
      return 0;
    },
    fd_close() {
      return 0;
    },
    fd_seek(...args) {
      const ptr = Number(args[args.length - 1]);
      dv().setBigUint64(ptr, 0n, true);
      return 0;
    },
    proc_exit(code) {
      throw new Error(`ctx.wasm proc_exit(${code})`);
    },
  };

  const { instance } = await WebAssembly.instantiate(bytes, {
    wasi_snapshot_preview1: wasi,
  });
  memory = instance.exports.memory;
  instance.exports._initialize();
  return instance;
}

// ---------------------------------------------------------------------------
// chost — what Python sees as `import chost`
// ---------------------------------------------------------------------------
function makeChost(wasm, pyodideFS) {
  const e = wasm.exports;
  const mem = () => new Uint8Array(e.memory.buffer);
  const enc = new TextEncoder();
  const imageDataCache = new Map(); // fbPtr -> ImageData (memory can't grow)
  const pixelCache = new Map(); // path -> {img, iw, ih} decoded pixels in wasm heap

  function alloc(n) {
    const p = e.malloc(n);
    if (!p) throw new Error(`ctx.wasm out of memory (malloc(${n}))`);
    return p;
  }

  function writeCString(s) {
    const bytes = enc.encode(s);
    const p = alloc(bytes.length + 1);
    mem().set(bytes, p);
    mem()[p + bytes.length] = 0;
    return p;
  }

  function readCString(ptr, maxLen = 256) {
    const m = mem();
    let end = ptr;
    while (end < ptr + maxLen && m[end] !== 0) end++;
    return new TextDecoder().decode(m.subarray(ptr, end));
  }

  return {
    e,

    parse(ctxPtr, s) {
      const p = writeCString(s);
      e.ctx_parse(ctxPtr, p);
      e.free(p);
    },

    textWidth(ctxPtr, s) {
      const p = writeCString(s);
      const w = e.ctx_text_width(ctxPtr, p);
      e.free(p);
      return w;
    },

    defineTexture(ctxPtr, eid, w, h, stride, fmt, bufPtr) {
      const p = writeCString(eid);
      const retEid = alloc(65);
      e.ctx_define_texture(ctxPtr, p, w, h, stride, fmt, bufPtr, retEid);
      const actual = readCString(retEid, 65);
      e.free(retEid);
      e.free(p);
      return actual;
    },

    drawTexture(ctxPtr, eid, x, y, w, h) {
      const p = writeCString(eid);
      e.ctx_draw_texture(ctxPtr, p, x, y, w, h);
      e.free(p);
    },

    image(ctxPtr, path, x, y, w, h) {
      // Decode a MEMFS image via stb inside ctx.wasm, then draw it. Matches
      // upstream fakes/ctx.py image(): decoded PIXELS are cached, but the
      // texture is (re)defined on every call — textures are serialized into
      // the target drawlist, so caching the eid across drawlists (e.g. after
      // a probe frame that is destroyed unrendered) would blank the image.
      let px = pixelCache.get(path);
      if (!px) {
        const data = pyodideFS().readFile(path); // Uint8Array
        const buf = alloc(data.length);
        mem().set(data, buf);
        const wh = alloc(12);
        const img = e.stbi_load_from_memory(buf, data.length, wh, wh + 4, wh + 8, 4);
        const dvw = new DataView(e.memory.buffer);
        const iw = dvw.getUint32(wh, true);
        const ih = dvw.getUint32(wh + 4, true);
        e.free(wh);
        e.free(buf);
        if (!img) throw new Error(`stb could not decode ${path}`);
        px = { img, iw, ih };
        pixelCache.set(path, px);
      }
      const eid = this.defineTexture(
        ctxPtr, path, px.iw, px.ih, px.iw * 4, 4 /* RGBA8 */, px.img
      );
      const p = writeCString(eid);
      e.ctx_draw_texture(ctxPtr, p, x, y, w, h);
      e.free(p);
    },

    blit(fbPtr) {
      if (!screenCtx) return;
      let imgData = imageDataCache.get(fbPtr);
      if (!imgData) {
        const view = new Uint8ClampedArray(e.memory.buffer, fbPtr, 240 * 240 * 4);
        imgData = new ImageData(view, 240, 240);
        imageDataCache.set(fbPtr, imgData);
      }
      screenCtx.putImageData(imgData, 0, 0);
      frameCount++;
    },

    setLeds(csv) {
      const colors = csv
        .split(",")
        .map((s) => s.trim().split(/\s+/).map(Number));
      post({ type: "leds", colors });
    },

    buttons: () => {
      const bits = input.buttons | input.pendingDown;
      input.pendingDown = 0;
      return bits;
    },
    acc: (i) => (i === 0 ? input.ax : input.ay),
    // Full IMU for fakes/imu.py: [ax, ay, az, gx, gy, gz].
    imu: (i) => {
      const m = input.imu;
      switch (i) {
        case 0: return m.ax;
        case 1: return m.ay;
        case 2: return m.az;
        case 3: return m.gx;
        case 4: return m.gy;
        default: return m.gz;
      }
    },
    nowMs,

    // Badge-pace accounting, fed by boot.py's frame hooks (seconds).
    frameReset() {
      pace.updS = pace.drawS = pace.renderS = 0;
    },
    noteUpdate(s) {
      pace.updS += s;
    },
    noteDraw(s) {
      pace.drawS += s;
    },
    noteRender(s) {
      pace.renderS += s;
    },
    // "This frame took elapsedS here; how much longer would the badge have
    // needed?" Returns extra seconds to sleep (0 with pacing off).
    paceWait(elapsedS) {
      if (!pace.on) return 0;
      const target =
        pace.updS * pace.pySlow +
        Math.max(
          0.05, // the firmware loop's own render_update sleep
          pace.drawS * pace.pySlow +
            pace.renderS * pace.ctxSlow +
            pace.displayMs / 1000,
        );
      return Math.max(0, target - elapsedS);
    },

    appError(json) {
      const error = JSON.parse(json);
      // Traceback-less synchronous reports still belong to the candidate being
      // probed, not the previously accepted app.
      if (error.generation == null && activeOperation?.generation != null) {
        error.generation = activeOperation.generation;
      }
      if (error.kind === "swap" && activeOperation?.type === "swap") {
        error.id = activeOperation.id;
      } else if (error.kind === "swap" && activeOperation?.type === "reset") {
        // reset_app() delegates to swap_app(carry=False), whose Python report
        // is named "swap". To the UI it is a reset failure: the previous app
        // and its exact source are still running.
        error.kind = "reset";
        error.id = activeOperation.id;
      }
      post({ type: "apperror", ...error });
    },
  };
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
let pyodide = null;
let swapFn = null;
let resetFn = null;
let installNativeFn = null;
const preReadyQueue = [];

async function fetchOk(rel) {
  const url = new URL(`${rel}?b=${BUILD}`, self.location.href);
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${r.status} fetching ${url.pathname}`);
  return r;
}

async function boot() {
  progress("loading badge renderer (ctx.wasm)");
  const wasmPromise = loadCtxWasm();
  const treePromise = fetchOk("./badge-tree.zip").then((r) => r.arrayBuffer());
  const bootPyPromise = fetchOk("./boot.py").then((r) => r.text());

  progress("loading Python (Pyodide)");
  const { loadPyodide } = await import(
    new URL("./pyodide/pyodide.js", self.location.href).href
  );
  pyodide = await loadPyodide({
    indexURL: new URL("./pyodide/", self.location.href).href,
  });
  pyodide.setStdout({
    batched: (s) => post({ type: "print", text: s, stream: "out" }),
  });
  pyodide.setStderr({
    batched: (s) => post({ type: "print", text: s, stream: "err" }),
  });

  progress("unpacking badge firmware");
  const wasm = await wasmPromise;
  pyodide.FS.mkdirTree("/badge");
  pyodide.unpackArchive(new Uint8Array(await treePromise), "zip", {
    extractDir: "/badge",
  });

  pyodide.registerJsModule("chost", makeChost(wasm, () => pyodide.FS));

  progress("booting badge OS");
  await pyodide.runPythonAsync(await bootPyPromise);
  swapFn = pyodide.globals.get("swap_app");
  resetFn = pyodide.globals.get("reset_app");
  installNativeFn = pyodide.globals.get("install_native_module");

  post({ type: "ready" });
  for (const m of preReadyQueue) handle(m);
  preReadyQueue.length = 0;

  setInterval(() => {
    const fps = frameCount * 2;
    frameCount = 0;
    post({
      type: "stats",
      fps,
      tSec: vclock.vms / 1000,
      paused: vclock.paused,
      speed: vclock.speed,
      pace: pace.on,
      suspended,
    });
  }, 500);
}

function doSwap(src, carry = true, id = null) {
  let ok = false;
  const generation = ++generationSeq;
  activeOperation = { type: "swap", id, generation };
  try {
    ok = swapFn(src, carry, generation);
  } catch (err) {
    post({
      type: "apperror",
      kind: "swap",
      message: String(err.message || err).split("\n").slice(-3).join("\n"),
      line: null,
      id,
    });
  } finally {
    activeOperation = null;
  }
  post({ type: "swapped", ok, id, generation: ok ? generation : null });
}

// Write a compiled C module (native/<name>.c → a wasm CPython extension) into
// Pyodide's FS so the next swap's `import <name>` runs the REAL C. The bytes
// come from the preview-compile worker (src/preview-build.js). Idempotent and
// cheap; a no-op module set clears nothing.
function installNativeModules(modules) {
  if (!installNativeFn || !modules) return;
  for (const [name, bytes] of Object.entries(modules)) {
    try {
      installNativeFn(name, bytes);
    } catch (err) {
      post({
        type: "print",
        stream: "err",
        text: `failed to load native module ${name}: ${err?.message || err}`,
      });
    }
  }
}

function handle(msg) {
  switch (msg.type) {
    case "native":
      // A batch of freshly compiled C modules, sent just before the swap
      // that imports them.
      installNativeModules(msg.modules);
      break;
    case "swap":
      doSwap(msg.src, msg.carry !== false, msg.id ?? null);
      break;
    case "reset": {
      const generation = ++generationSeq;
      const id = msg.id ?? null;
      activeOperation = { type: "reset", id, generation };
      try {
        const ok = Boolean(resetFn(generation));
        post({ type: "reset", ok, id, generation: ok ? generation : null });
      } catch (err) {
        post({
          type: "apperror",
          kind: "reset",
          message: String(err.message || err),
          line: null,
          id,
        });
        post({ type: "reset", ok: false, id, generation: null });
      } finally {
        activeOperation = null;
      }
      break;
    }
    case "buttons":
      input.pendingDown |= msg.bits & ~input.buttons;
      input.buttons = msg.bits;
      break;
    case "acc":
      input.ax = msg.x;
      input.ay = msg.y;
      break;
    case "imu":
      // The page merges its sources (device sensors / hover / tilt pad) and
      // sends one authoritative reading; _sim.acc mirrors x/y for the fakes
      // that only know the 2-axis pointer tilt.
      input.imu = {
        ax: msg.ax ?? 0,
        ay: msg.ay ?? 0,
        az: msg.az ?? 9.81,
        gx: msg.gx ?? 0,
        gy: msg.gy ?? 0,
        gz: msg.gz ?? 0,
      };
      input.ax = input.imu.ax;
      input.ay = input.imu.ay;
      break;
    case "clock":
      nowMs(); // settle accumulated time under the old settings first
      if (msg.paused !== undefined) vclock.paused = msg.paused;
      if (msg.speed !== undefined) vclock.speed = msg.speed;
      break;
    case "pace":
      if (msg.on !== undefined) pace.on = !!msg.on;
      if (msg.pySlow !== undefined) pace.pySlow = msg.pySlow;
      if (msg.ctxSlow !== undefined) pace.ctxSlow = msg.ctxSlow;
      if (msg.displayMs !== undefined) pace.displayMs = msg.displayMs;
      break;
    case "visibility":
      setSuspended(!!msg.hidden);
      break;
    case "step":
      vclock.vms += msg.ms || 50; // one badge frame
      break;
    case "capture":
      // Thumbnail for the gallery: a copy of the most recent blitted frame.
      // createImageBitmap (not transferToImageBitmap) so the visible canvas
      // keeps its frame; the bitmap transfers back zero-copy.
      if (!screenCtx) break;
      createImageBitmap(screenCtx.canvas)
        .then((bitmap) =>
          self.postMessage({ type: "captured", bitmap, id: msg.id ?? null }, [bitmap])
        )
        .catch(() => {});
      break;
    default:
      break;
  }
}

self.onmessage = (ev) => {
  const msg = ev.data;
  if (msg.type === "ping") {
    post({ type: "pong", id: msg.id });
    return;
  }
  if (msg.type === "init") {
    screenCtx = msg.canvas.getContext("2d");
    boot().catch((err) => {
      console.error(err);
      post({ type: "fatal", message: String(err.stack || err) });
    });
    return;
  }
  if (!swapFn && (msg.type === "swap" || msg.type === "reset" || msg.type === "native")) {
    preReadyQueue.push(msg);
    return;
  }
  handle(msg);
};
