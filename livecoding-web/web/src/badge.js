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
  let activeWork = null; // persists after dialog cancellation until serial cleanup ends
  const closingSessions = []; // auto-close events can land after the next session starts

  function focusedControl() {
    const el = document.activeElement;
    if (!dialog.open || !dialog.contains(el)) return null;
    return {
      id: el.id,
      action: el.dataset?.act,
      name: el.getAttribute?.("name"),
      value: el.value,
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
  }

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
    const focused = focusedControl();
    const s = session;
    if (!s) return;
    let html = `<header><strong>${esc(s.icon)} ${esc(s.title)}</strong>
      <button class="tbtn" data-act="close" title="close" aria-label="Close">✕</button></header>`;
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
    restoreControl(focused);
  }

  function wire() {
    for (const button of dialog.querySelectorAll('[data-act="close"]')) {
      button.addEventListener("click", () => dialog.close());
    }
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
    // Closing a dialog cannot cancel a WebSerial transaction already in
    // progress. A newly requested operation waits for that cleanup instead of
    // opening the same port concurrently.
    const priorWork = activeWork;
    if (priorWork) {
      s.status = "waiting for the previous badge operation to finish…";
      render();
      try {
        await priorWork;
      } catch {
        // Its own attempt owns the error; this session only needs the gate.
      }
      if (!guard()) return;
    }
    const work = Promise.resolve().then(() =>
      s.work({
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
      })
    );
    activeWork = work;
    try {
      const result = await work;
      if (!guard()) return;
      s.resolve(result);
      s.resolved = true;
      if (s.done) {
        s.phase = "done";
        render();
      } else {
        session = null;
        if (dialog.open) {
          closingSessions.push(s);
          dialog.close();
        }
      }
    } catch (err) {
      if (!guard()) return;
      s.error = err?.traceback || err?.message || String(err);
      s.errorKind = err?.kind || "";
      s.phase = "error";
      render();
    } finally {
      if (activeWork === work) activeWork = null;
    }
  }

  function run({ title, icon, work, done }) {
    if (session) {
      return Promise.reject(new Error("another badge operation is already open"));
    }
    return new Promise((resolve, reject) => {
      session = {
        title, icon, work, done,
        resolve, reject, resolved: false,
        log: [], phase: "working", status: "", anyDevice: false, error: "", errorKind: "",
      };
      render();
      if (!dialog.open) dialog.showModal();
      attempt();
    });
  }

  // Closing the dialog before an op has succeeded aborts it (the in-flight
  // serial session still finishes and reboots; its late result is ignored via
  // the guard). Only reject the caller's promise if it never resolved.
  dialog.addEventListener("close", () => {
    // An auto-closing read can resolve and the caller can start its next read
    // before the browser dispatches this close event. Associate that delayed
    // event with the session that requested it, never the newly opened one.
    const autoClosed = closingSessions.shift();
    const s = autoClosed || session;
    if (!autoClosed) session = null;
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

    // Write an app's files back to /apps/<name>/ + reboot. `source` is a
    // string (app.py only) or [{path, text|bytes}]. -> {stage,ok,bytes,files}.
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
              else if (ev.stage === "file") log(`✓ ${ev.path} written + read back (${ev.bytes} bytes)`);
            },
          }),
      });
    },
  };
}
