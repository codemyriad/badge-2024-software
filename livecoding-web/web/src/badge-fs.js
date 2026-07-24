// badge-fs.js — read and write the apps installed on a physical badge, over the
// same WebSerial raw REPL the flash flow uses. No DOM here: it opens a session,
// runs one of the /apps scripts, hands back parsed data (or throws), and always
// reboots the badge on the way out so a half-finished session never leaves the
// scheduler stopped.
//
// Session model is deliberately connect-per-action (per on-badge-editing-plan.md):
// getting the REPL means interrupting the badge's scheduler, which freezes the
// running app. So each listApps/readApp/writeApp opens, does its one thing, and
// machine.reset()s the badge back to life — no held-open connection, no badge
// left frozen. The sim stays the fast edit loop; the badge is the source/target.

import { serialSupported, requestBadgePort, ReplClient } from "./serial.js";
import { createMockPort } from "./mockserial.js";
import {
  LIST_APPS_SCRIPT,
  buildReadAppScript,
  buildWriteAppScript,
  jsonLineParser,
  isValidAppName,
  isValidAppFileName,
  bytesToB64,
} from "./badge-scripts.js";

const b64ToBytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const te = new TextEncoder();

export function initBadgeFs({ mock = false } = {}) {
  async function connect(anyDevice) {
    let port;
    if (mock) {
      port = createMockPort();
    } else {
      port = await requestBadgePort({ anyDevice }); // throws if the user cancels
    }
    const client = new ReplClient(port);
    try {
      await client.open();
    } catch (err) {
      // The device is in the chooser but open() failed — on Linux almost always
      // a port-permission problem, not a wedged badge. Tag it so the dialog can
      // show the real fix (shared with flash.js via port-help.js).
      err.kind = "open";
      throw err;
    }
    return client;
  }

  async function disconnect(client, { reboot = true } = {}) {
    // Reboot brings the scheduler (and, after a write, the edited app) back
    // cleanly — same machine.reset() as the flash cleanup. Best-effort: never
    // leave without trying to revive the badge.
    if (reboot) {
      try {
        await client.rebootFirmware();
      } catch {
        /* the write can race the CDC vanishing — that's the reset landing */
      }
    }
    await client.close();
  }

  // Run one script start-to-finish in its own session, streaming "!J" events to
  // onEvent, then reboot + close. anyDevice widens the port chooser ("badge not
  // listed?"). onProgress(text) is for human status lines in the dialog.
  async function session(script, { onEvent, onProgress, timeoutMs = 30000, anyDevice = false }) {
    onProgress?.("waiting for the port…");
    let client = null;
    try {
      // Keep the client local to this operation. Closing and reopening the
      // dialog can overlap sessions while an uncancellable chooser/command
      // settles; a shared slot would let one session exec on or close another
      // session's port.
      client = await connect(anyDevice);
      await client.interrupt(); // stop the scheduler (freezes the running app)
      await client.enterRaw();
      onProgress?.("talking to the badge…");
      const dec = new TextDecoder();
      const parse = jsonLineParser(onEvent);
      await client.exec(script, {
        timeoutMs,
        onStdout: (bytes) => parse(dec.decode(bytes, { stream: true })),
      });
    } finally {
      if (client) {
        onProgress?.("rebooting the badge…");
        await disconnect(client, { reboot: true });
      }
    }
  }

  return {
    supported: () => serialSupported() || mock,

    // -> [{name, py, mpy, size, meta}], the user apps installed under /apps.
    async listApps({ anyDevice = false, onProgress } = {}) {
      const apps = [];
      await session(LIST_APPS_SCRIPT, {
        anyDevice,
        onProgress,
        onEvent: (ev) => {
          if (!ev.done && ev.name && isValidAppName(ev.name)) apps.push(ev);
        },
      });
      apps.sort((a, b) => a.name.localeCompare(b.name));
      return apps;
    },

    // -> the decoded source of /apps/<name>/app.py. Throws for .mpy-only or
    // missing apps (there is no source to hand back).
    async readApp(name, { anyDevice = false, onProgress } = {}) {
      if (!isValidAppName(name)) throw new Error("bad app name");
      let read = null;
      await session(buildReadAppScript(name), {
        anyDevice,
        onProgress,
        onEvent: (ev) => {
          if (ev.stage === "read") read = ev;
        },
      });
      if (!read) throw new Error("the badge never answered — is it still plugged in?");
      if (!read.ok) throw new Error(read.error || "could not read the app");
      return new TextDecoder().decode(b64ToBytes(read.b64 || ""));
    },

    // Write a whole app under /apps/<name>/ (compile + space + readback
    // verified on the badge), then reboot so the launcher re-imports it.
    // `source` is either a string (written as app.py, the classic path) or
    // [{path, text | bytes}] for multi-file apps — .mpy artifacts ride as
    // bytes. onEvent forwards each "!J" stage to the dialog. Throws on any
    // failing stage.
    async writeApp(name, source, { anyDevice = false, onProgress, onEvent } = {}) {
      if (!isValidAppName(name)) throw new Error("bad app name");
      const list = typeof source === "string" ? [{ path: "app.py", text: source }] : source;
      const files = list.map((f) => {
        if (!isValidAppFileName(f.path)) throw new Error(`bad file name: ${f.path}`);
        const bytes = f.bytes ?? te.encode(f.text ?? "");
        return { path: f.path, b64: bytesToB64(bytes) };
      });
      const events = [];
      await session(buildWriteAppScript({ name, files }), {
        anyDevice,
        onProgress,
        timeoutMs: 60000,
        onEvent: (ev) => {
          events.push(ev);
          onEvent?.(ev);
        },
      });
      const failed = events.find((e) => e.ok === false);
      if (failed) throw new Error(`${failed.stage}: ${failed.error}`);
      const write = events.find((e) => e.stage === "write" && e.ok);
      if (!write) throw new Error("the write never completed");
      return write; // {stage:"write", ok:true, bytes}
    },
  };
}
