// badge.js — the user-facing side of editing apps installed on the badge: a
// small modal (reusing the flash dialog's look) wrapped around badge-fs.js.
//
// Each operation (read the app list, pull one app's source, push an edit back)
// is a single connect-per-action session: the dialog shows progress, and on
// failure the same port-permission help the flash dialog uses. Reads/opens
// auto-close on success (the result lands in the drawer or the editor); a write
// lingers on a "saved, rebooting" note until dismissed.

import { initBadgeFs } from "./badge-fs.js";
import { portOpenHelp } from "./port-help.js";

const $ = (sel) => document.querySelector(sel);
const esc = (s) =>
  String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

export function initBadge({ mock = false } = {}) {
  const fs = initBadgeFs({ mock });
  const dialog = $("#badge-dialog");
  let session = null; // the in-flight operation's dialog state (see run())

  function renderLog(s) {
    if (!s.log.length) return "";
    return `<pre class="flash-log">${s.log
      .map((l) => `<span class="${l.cls}">${esc(l.text)}</span>`)
      .join("\n")}</pre>`;
  }

  const anydevBox = (s) =>
    mock
      ? ""
      : `<label class="flash-anydev"><input type="checkbox" id="badge-anydev" ${s.anyDevice ? "checked" : ""}>
         show all serial devices (badge not listed?)</label>`;

  function render() {
    const s = session;
    if (!s) return;
    let html = `<header><strong>${esc(s.icon)} ${esc(s.title)}</strong>
      <button class="tbtn" data-act="close" title="close">✕</button></header>`;
    if (s.phase === "working") {
      html += `<div class="flash-body"><p class="flash-busy">${esc(s.status || "working…")}</p>
        ${renderLog(s)}</div>`;
    } else if (s.phase === "error" && s.errorKind === "open") {
      html += `<div class="flash-body">${portOpenHelp(s.error, esc)}
        ${anydevBox(s)}
        <button class="tbtn flash-primary" data-act="retry">try again</button></div>`;
    } else if (s.phase === "error") {
      html += `<div class="flash-body">
        <p class="flash-err">${esc(s.error)}</p>
        <p>The badge was rebooted (if it was reachable). Unplug/replug usually clears
        a wedged port.</p>
        ${anydevBox(s)}
        <button class="tbtn flash-primary" data-act="retry">try again</button></div>`;
    } else if (s.phase === "done") {
      html += `<div class="flash-body">${renderLog(s)}
        <p class="flash-ok">✓ ${esc(s.done)}</p>
        <button class="tbtn flash-primary" data-act="close">done</button></div>`;
    }
    dialog.innerHTML = html;
    wire();
  }

  function wire() {
    dialog.querySelector('[data-act="close"]')?.addEventListener("click", () => dialog.close());
    dialog.querySelector('[data-act="retry"]')?.addEventListener("click", () => {
      if (session) session.anyDevice = $("#badge-anydev")?.checked || false;
      attempt();
    });
  }

  // Run the current session's work once; on failure park on the error panel and
  // wait for "try again" (which calls attempt() afresh) or close.
  async function attempt() {
    const s = session;
    if (!s) return;
    s.phase = "working";
    s.log = [];
    s.status = "";
    s.error = "";
    s.errorKind = "";
    render();
    const guard = () => session === s; // a close/replace abandons this attempt
    try {
      const result = await s.work({
        anyDevice: s.anyDevice,
        onProgress: (text) => {
          if (!guard()) return;
          s.status = text;
          render();
        },
        log: (text, cls = "") => {
          if (!guard()) return;
          s.log.push({ text, cls });
          render();
        },
      });
      if (!guard()) return;
      s.resolve(result);
      s.resolved = true;
      if (s.done) {
        s.phase = "done";
        render();
      } else {
        session = null;
        if (dialog.open) dialog.close();
      }
    } catch (err) {
      if (!guard()) return;
      s.error = err?.traceback || err?.message || String(err);
      s.errorKind = err?.kind || "";
      s.phase = "error";
      render();
    }
  }

  function run({ title, icon, work, done }) {
    return new Promise((resolve, reject) => {
      session = {
        title, icon, work, done,
        resolve, reject, resolved: false,
        log: [], phase: "working", status: "", anyDevice: false, error: "", errorKind: "",
      };
      if (!dialog.open) dialog.showModal();
      attempt();
    });
  }

  // Closing the dialog before an op has succeeded aborts it (the in-flight
  // serial session still finishes and reboots; its late result is ignored via
  // the guard). Only reject the caller's promise if it never resolved.
  dialog.addEventListener("close", () => {
    const s = session;
    session = null;
    if (s && !s.resolved) s.reject(new Error("cancelled"));
  });

  return {
    supported: () => fs.supported(),

    // -> apps[] (each {name, py, mpy, size, meta}); rejects if cancelled.
    readApps() {
      return run({
        title: "read apps from the badge",
        icon: "⟳",
        work: ({ anyDevice, onProgress }) => fs.listApps({ anyDevice, onProgress }),
      });
    },

    // -> the app's source; rejects for compiled/missing apps or if cancelled.
    readApp(name) {
      return run({
        title: `open “${name}” from the badge`,
        icon: "↧",
        work: ({ anyDevice, onProgress }) => fs.readApp(name, { anyDevice, onProgress }),
      });
    },

    // Write source back to /apps/<name>/app.py + reboot. -> {stage,ok,bytes}.
    saveToBadge(name, source) {
      return run({
        title: `save “${name}” to the badge`,
        icon: "↥",
        done: "Saved. The badge is rebooting into your edited app.",
        work: ({ anyDevice, onProgress, log }) =>
          fs.writeApp(name, source, {
            anyDevice,
            onProgress,
            onEvent: (ev) => {
              if (ev.ok === false) log(`✗ ${ev.stage}: ${ev.error}`, "err");
              else if (ev.stage === "space") log(`✓ ${ev.free} bytes free on the badge`);
              else if (ev.stage === "write") log(`✓ app.py written + read back (${ev.bytes} bytes)`);
            },
          }),
      });
    },
  };
}
