// mockserial.js — a fake Tildagon on a fake serial port, for headless QA of
// the flash dialog. Speaks just enough of the raw REPL + raw-paste protocol
// to exercise every code path in serial.js: interrupt, banner, flow-control
// windows, "!J" progress streaming, WP failure.
//
//   ?mockserial=1     firmware v1.12.3 (fine)
//   ?mockserial=old   firmware v1.10.0 (triggers the update-firmware warning)
//
// The fake badge has two hexpansions plugged in:
//   port 2: blank EEPROM, writable       (the happy path)
//   port 5: "Protogon" header, P1 shorted (flash fails at the header verify)

const enc = new TextEncoder();

// A fake /apps tree, module-level so a write in one session is visible to a
// read in the next (connect-per-action opens a fresh port each time). Two apps:
// an editable .py one and a compiled .mpy one (read-only, no source on device).
const utf8ToB64 = (s) => btoa(String.fromCharCode(...new TextEncoder().encode(s)));
const MOCK_APPS = new Map([
  ["snake", {
    py: true, mpy: false, meta: { name: "Snake", version: "1.2" },
    source: `# snake -- the classic, on the badge\nimport app\n\nSPEED = 6\n\n\nclass Snake(app.App):\n    def draw(self, ctx):\n        ctx.rgb(0, 0.6, 0.2).rectangle(-120, -120, 240, 240).fill()\n\n\n__app_export__ = Snake\n`,
  }],
  ["clock", {
    py: false, mpy: true, meta: { name: "Clock", version: "0.9" },
    source: null, // compiled: no source on the device
  }],
]);

function scanResult(mode) {
  return [
    { fw: mode === "old" ? "v1.10.0" : "v1.12.3" },
    { port: 2, addr: 0x50, alen: 2, size: 8192, writable: true },
    { port: 5, addr: 0x50, alen: 2, size: 8192, writable: false,
      name: "Protogon", vid: 0xcafe, pid: 0x7061 },
    { done: true },
  ];
}

export function createMockPort() {
  const mode = new URLSearchParams(location.search).get("mockserial");
  const SCAN_RESULT = scanResult(mode);
  let out = null; // ReadableStream controller
  let closed = false;
  const emit = (s) => {
    if (closed || !out) return;
    try {
      out.enqueue(typeof s === "string" ? enc.encode(s) : s);
    } catch {
      closed = true;
      out = null;
    }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const WINDOW = 128;
  const state = {
    mode: "friendly", // friendly | raw | paste
    pending: [], // bytes not yet interpreted
    paste: null, // {collected: [], since: 0}
  };

  async function runScript(src) {
    if (src.includes("_probe_writable")) {
      for (const line of SCAN_RESULT) {
        await sleep(60);
        emit("!J" + JSON.stringify(line) + "\r\n");
      }
      return;
    }
    // --- on-badge editing scripts (/apps) --------------------------------------
    const J = (o) => emit("!J" + JSON.stringify(o) + "\r\n");
    if (src.includes('APP_DIR = "/apps"')) {
      for (const [name, a] of MOCK_APPS) {
        await sleep(40);
        J({ name, py: a.py, mpy: a.mpy,
            size: a.source ? utf8ToB64(a.source).length : 512, meta: a.meta });
      }
      J({ done: true });
      return;
    }
    if (src.includes('PATH = "/apps/"')) {
      const name = src.match(/^NAME = "([^"]*)"/m)?.[1];
      const a = MOCK_APPS.get(name);
      await sleep(80);
      if (a?.py && a.source != null) {
        J({ stage: "read", ok: true, bytes: a.source.length, b64: utf8ToB64(a.source) });
      } else {
        J({ stage: "read", ok: false, error: "no app.py (compiled-only, or the app is gone)" });
      }
      return;
    }
    if (src.includes('D = "/apps/"') && src.includes("def run():")) {
      // buildWriteAppScript: FILES = json.loads("<json of [[path, b64]...]>")
      const name = src.match(/^NAME = (".*")$/m)?.[1];
      const filesLit = src.match(/^FILES = json\.loads\((".*")\)$/m)?.[1];
      const appName = name ? JSON.parse(name) : "";
      const files = filesLit ? JSON.parse(JSON.parse(filesLit)) : [];
      await sleep(40);
      J({ stage: "compile", ok: true });
      await sleep(30);
      J({ stage: "space", ok: true, free: 128000 });
      let total = 0;
      let source = null;
      for (const [path, b64] of files) {
        await sleep(50);
        const bytes = atob(b64 || "").length;
        total += bytes;
        if (path === "app.py") {
          source = new TextDecoder().decode(
            Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
          );
        }
        J({ stage: "file", ok: true, path, bytes });
      }
      // Persist so a follow-up read reflects the edit (round-trip QA).
      const prev = MOCK_APPS.get(appName) || { mpy: false, meta: {} };
      MOCK_APPS.set(appName, { ...prev, py: source != null, source });
      J({ stage: "write", ok: true, bytes: total, files: files.length });
      return;
    }
    const portMatch = src.match(/^PORT = (\d+)/m);
    if (portMatch) {
      // FLASH_TEMPLATE: FILES = [... json.loads("<json of [[fname, b64]...]>")]
      const port = Number(portMatch[1]);
      const filesLit = src.match(/json\.loads\((".*")\)\]$/m)?.[1];
      const files = filesLit ? JSON.parse(JSON.parse(filesLit)) : [];
      const J = (o) => emit("!J" + JSON.stringify(o) + "\r\n");
      await sleep(80);
      J({ stage: "detect", ok: true, addr: 0x50 });
      await sleep(60);
      J({ stage: "compile", ok: true });
      await sleep(120);
      if (port === 5) {
        J({ stage: "header", ok: false,
            error: "header did not stick - P1 write-protect jumper shorted?" });
        return;
      }
      J({ stage: "header", ok: true });
      emit("4 ioctl 5\r\n"); // firmware noise the parser must ignore
      await sleep(200);
      J({ stage: "format", ok: true, free: 6656 });
      let total = 0;
      for (const [fname, b64] of files) {
        await sleep(120);
        const bytes = atob(b64 || "").length;
        total += bytes;
        J({ stage: "file", ok: true, fname, bytes });
      }
      J({ stage: "write", ok: true, bytes: total, files: files.length });
      J({ stage: "done", ok: true });
    }
  }

  // Run the collected program, then close out the exec exactly like a real
  // badge: stdout 0x04, (empty) stderr 0x04, ">" prompt. NOT awaited by feed()
  // so the write() that sent the final 0x04 resolves immediately and the
  // client is already in _readUntil when output streams — exercising the
  // incremental onStdout path.
  function finishExec(src) {
    runScript(src)
      .then(() => {
        if (closed) return;
        emit("\x04"); // end of stdout
        emit("\x04"); // empty error section
        emit(">");
      })
      .catch(() => {});
  }

  const noRawPaste = mode === "classic" || mode === "old";

  async function feed(chunk) {
    for (const b of chunk) {
      if (state.mode === "paste") {
        if (b === 0x04) {
          const src = new TextDecoder().decode(Uint8Array.from(state.paste.collected));
          state.paste = null;
          state.mode = "raw";
          emit("\x04"); // ack: received + compiled
          finishExec(src);
          continue;
        }
        state.paste.collected.push(b);
        if (++state.paste.since >= WINDOW) {
          state.paste.since = 0;
          emit("\x01"); // free another flow-control window
        }
        continue;
      }
      // Classic raw mode: collect code bytes until 0x04, reply "OK", then run.
      if (state.mode === "classic") {
        if (b === 0x04) {
          const src = new TextDecoder().decode(Uint8Array.from(state.paste.collected));
          state.paste = null;
          state.mode = "raw";
          emit("OK");
          finishExec(src);
          continue;
        }
        state.paste.collected.push(b);
        continue;
      }
      // Once raw-paste is off, an exec after the first sends raw code with no
      // \x05A\x01 probe. In raw mode, a non-control byte at the START of a
      // sequence (pending empty, so not the 'A' inside a \x05A\x01 probe)
      // begins classic code.
      if (state.mode === "raw" && noRawPaste && b > 0x05 && state.pending.length === 0) {
        state.mode = "classic";
        state.paste = { collected: [b] };
        continue;
      }
      state.pending.push(b);
    }

    // Interpret control sequences outside paste/classic mode.
    const text = String.fromCharCode(...state.pending);
    if (text.includes("\x05A\x01") && state.mode === "raw") {
      state.pending = [];
      if (noRawPaste) {
        // Understood but unsupported: the client must fall back to classic raw.
        state.mode = "classic";
        state.paste = { collected: [], since: 0 };
        emit("R\x00");
      } else {
        state.mode = "paste";
        state.paste = { collected: [], since: 0 };
        emit("R\x01");
        emit(Uint8Array.of(WINDOW & 0xff, WINDOW >> 8));
      }
    } else if (text.includes("\x01")) {
      state.pending = [];
      state.mode = "raw";
      emit("\r\nraw REPL; CTRL-B to exit\r\n>");
    } else if (text.includes("\x02")) {
      state.pending = [];
      state.mode = "friendly";
      emit("\r\n>>> ");
    } else if (text.includes("\x03")) {
      state.pending = [];
      if (state.mode === "friendly") {
        emit("\r\nKeyboardInterrupt\r\n>>> ");
      } else {
        emit("\r\n>");
      }
    } else if (state.mode === "friendly" && text.includes("machine.reset()")) {
      // Hard reset: the real badge's USB CDC drops instantly and re-enumerates.
      // Model that as a banner then a disconnect (which surfaces to the client
      // as "the badge disconnected" from its read loop).
      state.pending = [];
      emit("\r\nMPY: hard reset\r\n");
      try {
        out?.close();
      } catch {}
    } else if (text.includes("\x04")) {
      state.pending = [];
      if (state.mode === "friendly") {
        emit("MPY: soft reboot\r\n[mock badge] scheduler up, hexpansions mounted\r\n");
      }
    } else if (state.pending.length > 64) {
      state.pending = [];
    }
  }

  return {
    readable: new ReadableStream({
      start(c) {
        closed = false;
        out = c;
      },
    }),
    writable: new WritableStream({
      async write(chunk) {
        await feed(chunk);
      },
    }),
    async open() {},
    async close() {
      closed = true;
      try {
        out?.close();
      } catch {}
      out = null;
    },
    async setSignals() {},
    getInfo: () => ({ usbVendorId: 0x16d0, usbProductId: 0x120e }),
  };
}
