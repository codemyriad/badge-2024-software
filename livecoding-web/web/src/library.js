// library.js — the gallery and your snippets: the browse-flyout cards, the
// name/save toolbar, hash routing, and the never-lose-work draft flow.
//
// What's on screen is always one of:
//   demo     read-only source shipped with the site (#tixy). Editing forks:
//            "save" makes a snippet; the demo itself never changes.
//   snippet  yours, in localStorage (#s/<id>). Save overwrites, fork copies.
//   new      a fresh template (#new). Saving creates the snippet.
//   shared   code carried entirely in the URL (#gz/<deflate+base64url>).
//
// Every debounced edit is autosaved as a draft keyed by what's being edited,
// so closing the tab mid-edit loses nothing: coming back to that demo or
// snippet restores the draft (with a "restored unsaved edits" note and a
// revert button).
//
// The flyout lists every demo and every snippet as a card: captured-frame
// thumbnail (previews.js), name, "size · date" meta, and flash / duplicate /
// delete quick actions. A search box filters both sections by name.

import * as store from "./store.js";
import * as previews from "./previews.js";
import { makeZip } from "./zipfile.js";

const $ = (sel) => document.querySelector(sel);

// Bust caches that ignore no-store for the demo sources too (some
// CDNs cache them for a week; the page's own entry points are already
// ?b=-versioned, but these runtime fetches weren't).
const BUILD = typeof __BUILD_ID__ === "string" ? __BUILD_ID__ : "dev";

// The starting point for a brand-new snippet: small, alive, and built to be
// pulled apart — every number scrubs, both colours get swatches.
const NEW_TEMPLATE = `# untitled -- a dot on a string. Make it yours.
#
# BUTTONS   CANCEL exits (on a real badge)
import app
import math
from events.input import Buttons, BUTTON_TYPES
from system.eventbus import eventbus
from system.scheduler.events import RequestForegroundPushEvent

# ------------------------------ tweak me -------------------------------------
BG     = (0.05, 0.05, 0.10)   # background colour
INK    = (1.0, 0.75, 0.2)     # dot colour
SPEED  = 1.0                  # how fast time flows for this app
SWING  = 80                   # how far the dot swings, px (screen is 240x240)
SIZE   = 12.0                 # dot radius


class Mine(app.App):
    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False
        self.t = 0.0

    def update(self, delta):
        if not self.fg:
            eventbus.emit(RequestForegroundPushEvent(self))
            self.fg = True
        self.t += (delta / 1000.0) * SPEED
        if self.button_states.get(BUTTON_TYPES["CANCEL"]):
            self.button_states.clear()
            self.minimise()
            return False
        return True

    def draw(self, ctx):
        ctx.save()
        ctx.rgb(BG[0], BG[1], BG[2]).rectangle(-120, -120, 240, 240).fill()
        x = math.sin(self.t) * SWING
        y = math.cos(self.t * 1.3) * SWING
        ctx.rgb(INK[0], INK[1], INK[2])
        ctx.arc(x, y, SIZE, 0, 6.2832, True).fill()
        ctx.restore()


__app_export__ = Mine

# ------------------------------ try this --------------------------------------
# - drag the 1.3 in draw(): 1.0 is a circle, 2.0 a figure-eight, 1.618...?
# - make it a comet: draw several dots at self.t - i * 0.05, smaller each time
`;

// A short stable hash so two different share links get two different draft
// keys (a constant "shared" key would show link A's edits when you open B).
function hash32(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

const refKey = (ref) =>
  ref.kind === "demo" ? `demo:${ref.id}`
  : ref.kind === "snippet" ? `snip:${ref.id}`
  : ref.kind === "badge" ? `badge:${ref.name}`
  : ref.kind === "shared" ? `shared:${hash32(ref.data)}`
  : "new";

const refHash = (ref) =>
  ref.kind === "demo" ? `#${ref.id}`
  : ref.kind === "snippet" ? `#s/${ref.id}`
  : ref.kind === "badge" ? `#b/${ref.name}`
  : ref.kind === "shared" ? `#gz/${ref.data}`
  : "#new";

// App names on the badge are whitelisted to this shape everywhere (JS + Python);
// don't route a hash like "#b/../../etc" into a badge ref.
const BADGE_NAME_RE = /^[A-Za-z0-9_-]+$/;

function parseHash(hash, manifest) {
  const h = hash.replace(/^#/, "");
  if (!h) return null;
  if (h === "new") return { kind: "new" };
  if (h.startsWith("s/")) return { kind: "snippet", id: h.slice(2) };
  if (h.startsWith("b/")) {
    const name = h.slice(2);
    return BADGE_NAME_RE.test(name) ? { kind: "badge", name } : null;
  }
  if (h.startsWith("gz/")) return { kind: "shared", data: h.slice(3) };
  if (manifest.some((d) => d.id === h)) return { kind: "demo", id: h };
  return null;
}

// Walk one line of Python and return the triple-quote state at its end, given
// the state at its start (null, or the active `"""`/`'''` delimiter). Enough
// of a tokenizer to know when a line is "inside a docstring": it tracks
// single- and triple-quoted strings and stops at a `#` that starts a comment,
// so a `#` inside a string is never mistaken for a comment and a `"""` inside
// a comment never opens a string.
// Index just past the closing `delim` at or after `from`, honouring `\`
// escapes, or -1 if the delimiter doesn't close on this line.
function closeTripleAt(line, from, delim) {
  let i = from;
  while (i < line.length) {
    if (line[i] === "\\") {
      i += 2;
      continue;
    }
    if (line.slice(i, i + 3) === delim) return i + 3;
    i++;
  }
  return -1;
}

function scanTriple(line, triple) {
  let i = 0;
  if (triple) {
    const end = closeTripleAt(line, 0, triple);
    if (end < 0) return triple; // still open at end of line
    i = end;
    triple = null;
  }
  let quote = null; // active single-line string delimiter
  while (i < line.length) {
    const c = line[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      i++;
      continue;
    }
    if (c === "#") return null; // rest of the line is a comment
    if ((c === '"' || c === "'") && line.slice(i, i + 3) === c + c + c) {
      const t = c + c + c;
      const end = closeTripleAt(line, i + 3, t);
      if (end < 0) return t; // opens a docstring that runs past this line
      i = end;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    i++;
  }
  return null;
}

// Strip full-line comments and blank runs before flashing (they waste EEPROM),
// like slim() in the badge-side flasher — but correctly skip lines inside a
// triple-quoted docstring, where a leading "#" is data, not a comment.
export function slimPython(src) {
  const out = [];
  let blank = false;
  let triple = null;
  for (const line of src.split("\n")) {
    if (triple === null && line.trim().startsWith("#")) continue;
    const wasInString = triple !== null;
    triple = scanTriple(line, triple);
    const s = line.trim();
    if (!s && !wasInString) {
      if (blank) continue;
      blank = true;
    } else {
      blank = false;
    }
    out.push(line.replace(/\s+$/, ""));
  }
  return out.join("\n").replace(/^\n+/, "") + "\n";
}

const utf8len = (s) => new TextEncoder().encode(s).length;

// ~6.5 KB: 15 x 512-byte littlefs blocks minus the superblock pair, minus
// metadata — measured on real provisioning runs. The flash dialog re-checks
// the true number on the badge before writing.
export const EEPROM_BUDGET = 6500;

const slimKb = (src) => `${(utf8len(slimPython(src)) / 1024).toFixed(1)} KB`;

// Card meta dates read like the design: "today", "yesterday", "3d ago",
// then "May 20" (with the year once it isn't this one).
function relDate(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  const now = new Date();
  const mid = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((mid(now) - mid(d)) / 86400000);
  if (days <= 0) return "today";
  if (days === 1) return "yesterday";
  if (days < 7) return `${days}d ago`;
  const opts = { month: "short", day: "numeric" };
  if (d.getFullYear() !== now.getFullYear()) opts.year = "numeric";
  return d.toLocaleDateString("en", opts);
}

// ---------------------------------------------------------------------------

export async function initLibrary({
  setCode,
  getCode,
  onTitle,
  onPicked,
  onFlashRequest,
  setEditable = () => {},
  badge = null, // the on-badge ops from badge.js (readApps/readApp/saveToBadge)
}) {
  const res = await fetch(`demos/demos.json?b=${BUILD}`);
  if (!res.ok) throw new Error(`${res.status} loading demos.json`);
  const manifest = await res.json();

  const state = {
    ref: null, // what the buffer belongs to
    baseline: "", // last saved / shipped source for that ref
    dirty: false,
    manifest,
  };

  // Source pulled from (or last written to) the badge this session, keyed by app
  // name. switchTo()/resolveBaseline() read from here rather than re-hitting the
  // device — a badge read is an explicit, progress-tracked action, never silent.
  const badgeCache = new Map(); // name -> { source, mpy, meta }

  // The current buffer's provenance — drives the toolbar chip, banner and action
  // buttons. Derived from ref.kind (+ a snippet's basedOn lineage).
  function provenanceOf(ref) {
    if (!ref) return "local";
    if (ref.kind === "demo") return "sample";
    if (ref.kind === "badge") return ref.mpy ? "badge-ro" : "badge";
    if (ref.kind === "snippet") return store.getSnippet(ref.id)?.basedOn ? "fork" : "local";
    return ref.kind; // "new" | "shared"
  }

  // Friendly name of what a fork was forked from ("forked from {origin}").
  function originName(ref) {
    if (ref.kind !== "snippet") return null;
    const b = store.getSnippet(ref.id)?.basedOn;
    if (!b) return null;
    return manifest.find((d) => d.id === b)?.title || b;
  }

  // Demo sources, fetched once up front: cards need sizes, duplicate needs
  // code, switching becomes instant, and the preview pre-generator needs
  // something to run. ~50 KB total, same-origin, cached.
  const srcCache = new Map();
  const prefetchDone = Promise.allSettled(
    manifest.map((d) =>
      fetch(`demos/${d.id}.py?b=${BUILD}`)
        .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`${r.status}`))))
        .then((text) => srcCache.set(d.id, text))
    )
  );

  // --- toolbar elements ------------------------------------------------------
  const nameInput = $("#snip-name");
  const saveBtn = $("#btn-save");
  const revertBtn = $("#btn-revert");
  const editCopyBtn = $("#btn-edit-copy"); // "✎ edit a copy" / "✎ save a copy locally"
  const saveLocalBtn = $("#btn-save-local"); // badge: fork into My programs
  const saveBadgeBtn = $("#btn-save-badge"); // badge: write back over USB
  const provChip = $("#prov-chip");
  const banner = $("#editor-banner");
  const sizeBadge = $("#size-badge");
  const msgEl = $("#toolbar-msg");
  const menuFork = $("#menu-fork");
  const menuDelete = $("#menu-delete");

  const esc = (s) =>
    String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  let msgTimer = null;
  function toast(text) {
    msgEl.textContent = text;
    msgEl.classList.add("show");
    clearTimeout(msgTimer);
    msgTimer = setTimeout(() => msgEl.classList.remove("show"), 2600);
  }

  function currentName() {
    if (state.ref.kind === "demo") {
      return manifest.find((d) => d.id === state.ref.id)?.title || state.ref.id;
    }
    if (state.ref.kind === "badge") return state.ref.name;
    return nameInput.value.trim() || "untitled";
  }

  function updateToolbar() {
    const { ref, dirty } = state;
    const prov = provenanceOf(ref);
    const isSnippet = ref.kind === "snippet";
    // A pending rename counts as unsaved too, so the dirty dot / revert nudge
    // you to save it (a rename isn't in the autosaved draft).
    const renamed = isSnippet && currentName() !== getSnippetName();
    const unsaved = dirty || renamed;

    // The name is an editable field only for buffers you own by name; sample /
    // badge / shared show it as a fixed label (their identity isn't yours to rename).
    const nameIsLabel =
      prov === "sample" || prov === "badge" || prov === "badge-ro" || ref.kind === "shared";
    nameInput.readOnly = nameIsLabel;
    nameInput.classList.toggle("as-label", nameIsLabel);

    renderProvChip(prov, ref);
    renderBanner(prov);

    // Only states with a local baseline can revert (samples/mpy have nothing to
    // revert to; the fork/save path is their edit surface).
    const canRevert = prov === "local" || prov === "fork" || prov === "badge";
    $("#dirty-dot").hidden = !(unsaved && canRevert);
    revertBtn.hidden = !(unsaved && canRevert);

    const showSave = prov === "local" || prov === "fork" || prov === "new" || prov === "shared";
    saveBtn.hidden = !showSave;
    saveBtn.textContent = isSnippet ? "save" : "save as program";
    saveBtn.title = isSnippet
      ? "overwrite this program (Ctrl+S)"
      : "keep this as a program (Ctrl+S)";
    saveBtn.disabled = isSnippet && !unsaved;

    // sample + badge-ro: the primary action is "make it yours" (lime).
    editCopyBtn.hidden = !(prov === "sample" || prov === "badge-ro");
    editCopyBtn.textContent = prov === "badge-ro" ? "✎ save a copy locally" : "✎ edit a copy";

    // badge: fork-locally (neutral) beside save-to-badge (amber primary).
    saveLocalBtn.hidden = prov !== "badge";
    saveBadgeBtn.hidden = prov !== "badge";

    menuDelete.hidden = !isSnippet;
    updateSize(getCode());
  }

  function renderProvChip(prov, ref) {
    let cls = "";
    let html = "";
    let title = "";
    if (prov === "local") {
      cls = "local";
      html = `<span class="prov-dot"></span>saved locally`;
      title = "your programs live in this browser and work offline";
    } else if (prov === "fork") {
      cls = "fork";
      const o = originName(ref);
      html =
        `<span class="prov-dot"></span>your copy · saved locally` +
        (o ? `<span class="prov-origin">forked from ${esc(o)}</span>` : "");
      title = "your own copy — the original stays untouched";
    } else if (prov === "sample") {
      cls = "sample";
      html = `🔒 original sample · read-only`;
      title = "the bundled sample stays as shipped; your edits fork a copy";
    } else if (prov === "badge") {
      cls = "badge";
      html = `<span class="prov-dot"></span>on the badge · /apps/${esc(ref.name)}`;
      title = "an app installed on your badge, edited over USB";
    } else if (prov === "badge-ro") {
      cls = "badge-ro";
      html = `🔒 on the badge · compiled (.mpy)`;
      title = "compiled app — its source isn't on the device";
    }
    provChip.hidden = !cls;
    provChip.className = cls;
    provChip.innerHTML = html;
    provChip.title = title;
  }

  function renderBanner(prov) {
    let cls = "";
    let html = "";
    if (prov === "sample") {
      cls = "amber";
      html =
        "🔒 You're viewing the original sample. Your edits are saved as your own " +
        "copy — the sample stays untouched.";
    } else if (prov === "badge-ro") {
      cls = "amber";
      html =
        "🔒 Compiled app — its source isn't on the device, so it opens read-only. " +
        "Save a copy locally to tinker with it.";
    } else if (prov === "badge") {
      cls = "blue";
      html =
        "↥ Editing the copy on your badge. <b>Save to badge</b> writes it back over " +
        "USB and reboots; <b>save a copy locally</b> forks it into your programs.";
    }
    banner.hidden = !cls;
    banner.className = cls;
    banner.innerHTML = html;
  }

  function getSnippetName() {
    return state.ref.kind === "snippet"
      ? store.getSnippet(state.ref.id)?.name
      : null;
  }

  function updateSize(src) {
    const slim = utf8len(slimPython(src));
    sizeBadge.textContent = `${(slim / 1024).toFixed(1)} KB`;
    const over = slim > EEPROM_BUDGET;
    const warn = !over && slim > EEPROM_BUDGET * 0.85;
    sizeBadge.classList.toggle("over", over);
    sizeBadge.classList.toggle("warn", warn);
    sizeBadge.title =
      `${slim} bytes after comments are stripped (as flashed to a hexpansion` +
      ` EEPROM; ~${EEPROM_BUDGET} fit). Raw: ${utf8len(src)} bytes.` +
      (over ? " TOO BIG to flash — trim it." : "");
  }

  // --- gallery cards -----------------------------------------------------------
  let searchQuery = "";

  function makeAction(cls, glyph, title, onClick) {
    const b = document.createElement("button");
    b.className = cls;
    b.textContent = glyph;
    b.title = title;
    b.addEventListener("click", (ev) => {
      ev.stopPropagation();
      onClick();
    });
    return b;
  }

  function makeCard({ ref, name, meta, title, deletable }) {
    const key = refKey(ref);
    const card = document.createElement("div");
    card.className = "card";
    card.dataset.key = key;
    card.dataset.search = `${name} ${title || ""}`.toLowerCase();
    if (title) card.title = title;

    const thumb = document.createElement("div");
    thumb.className = "thumb";
    previews.bindThumb(thumb, key);

    const text = document.createElement("div");
    text.className = "card-text";
    const nameEl = document.createElement("div");
    nameEl.className = "card-name";
    nameEl.textContent = name;
    const metaEl = document.createElement("div");
    metaEl.className = "card-meta";
    metaEl.textContent = meta;
    text.append(nameEl, metaEl);

    const actions = document.createElement("div");
    actions.className = "card-actions";
    actions.append(
      makeAction("card-flash", "⚡", `flash “${name}” to a hexpansion`, () =>
        onFlashRequest(ref)
      ),
      makeAction("card-dup", "⧉", `duplicate “${name}” as a new snippet`, () =>
        duplicateCard(ref)
      )
    );
    if (deletable) {
      actions.append(
        makeAction("card-del", "✕", `delete “${name}”`, () => deleteCard(ref))
      );
    }

    card.append(thumb, text, actions);
    // The old chips were <button>s; keep the gallery keyboard-reachable.
    card.tabIndex = 0;
    card.setAttribute("role", "button");
    card.setAttribute("aria-label", `open ${name}`);
    const pick = () => {
      switchTo(ref);
      onPicked?.();
    };
    card.addEventListener("click", pick);
    card.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter" && ev.key !== " ") return;
      if (ev.target !== card) return; // let the quick-action buttons be buttons
      ev.preventDefault();
      pick();
    });
    return card;
  }

  // The "Samples" section: the bundled demos, demoted (1B) to a collapsed
  // disclosure at the bottom of the drawer.
  function buildDemoCards() {
    const box = $("#demo-cards");
    box.textContent = "";
    for (const demo of manifest) {
      const src = srcCache.get(demo.id);
      box.appendChild(
        makeCard({
          ref: { kind: "demo", id: demo.id },
          name: demo.title,
          meta: src ? slimKb(src) : "…",
          title: demo.blurb || demo.id,
          deletable: false,
        })
      );
    }
    $("#samples-count").textContent = manifest.length;
    markActiveCard();
    applyFilter();
  }

  // Samples default collapsed (demos are a quiet background resource) — but we
  // auto-open them while you have no programs of your own, so there's always
  // something to start from. Once you click the disclosure yourself, your
  // choice sticks for the session.
  let samplesOpen = false;
  let samplesPinnedByUser = false;

  function setSamplesOpen(open, byUser = false) {
    if (byUser) samplesPinnedByUser = true;
    samplesOpen = open;
    $("#samples-chevron").textContent = open ? "▾" : "▸";
    $("#btn-samples").setAttribute("aria-expanded", String(open));
    applyFilter();
  }

  // The "My programs" section: your saved snippets, the primary content.
  function buildMineCards() {
    const box = $("#mine-cards");
    box.textContent = "";
    const snippets = store.listSnippets();
    for (const s of snippets) {
      box.appendChild(
        makeCard({
          ref: { kind: "snippet", id: s.id },
          name: s.name,
          meta: `${slimKb(s.code)} · ${relDate(s.updatedAt || s.createdAt)}`,
          title: s.basedOn ? `based on ${s.basedOn}` : "your program",
          deletable: true,
        })
      );
    }
    $("#mine-count").textContent = snippets.length;
    $("#programs-count").textContent = snippets.length; // top-bar count badge
    if (!samplesPinnedByUser) setSamplesOpen(snippets.length === 0);
    markActiveCard();
    applyFilter();
  }

  function markActiveCard() {
    const key = state.ref ? refKey(state.ref) : "";
    for (const el of document.querySelectorAll(".card")) {
      el.classList.toggle("active", el.dataset.key === key);
    }
  }

  function applyFilter() {
    const q = searchQuery.trim().toLowerCase();
    let mineShown = 0;
    let samplesShown = 0;
    for (const card of document.querySelectorAll("#mine-cards .card")) {
      const hit = !q || card.dataset.search.includes(q);
      card.hidden = !hit;
      if (hit) mineShown++;
    }
    for (const card of document.querySelectorAll("#demo-cards .card")) {
      const hit = !q || card.dataset.search.includes(q);
      card.hidden = !hit;
      if (hit) samplesShown++;
    }
    const hasSnippets = store.listSnippets().length > 0;
    $("#mine-head").hidden = Boolean(q) && !mineShown;
    $("#mine-empty").hidden = hasSnippets || Boolean(q);
    // Hide the Samples disclosure entirely only when a search excludes every
    // sample; otherwise show it. While searching, reveal the matching samples
    // regardless of the collapsed state so the box filters everything.
    const showSamples = !q || samplesShown > 0;
    $("#btn-samples").hidden = !showSamples;
    $("#samples-list").hidden = !showSamples || !(samplesOpen || Boolean(q));
    // The "On the badge" section is a live-device view, not a text corpus — hide
    // it (and its divider) while a search is active so results stay to programs
    // + samples. Both drawer dividers ride with their sections.
    $("#badge-divider").hidden = Boolean(q);
    $("#btn-badge-sec").hidden = Boolean(q);
    $("#badge-list").hidden = Boolean(q) || !badgeOpen;
    for (const d of document.querySelectorAll(".drawer-divider")) {
      if (d.id !== "badge-divider") d.hidden = !showSamples;
    }
  }

  $("#gallery-search").addEventListener("input", (ev) => {
    searchQuery = ev.target.value;
    applyFilter();
  });

  $("#btn-samples").addEventListener("click", () => setSamplesOpen(!samplesOpen, true));

  // --- card quick actions ---------------------------------------------------------
  function baselineOf(ref) {
    if (ref.kind === "demo") return srcCache.get(ref.id) ?? null;
    if (ref.kind === "snippet") return store.getSnippet(ref.id)?.code ?? null;
    return null;
  }

  async function duplicateCard(ref) {
    let code = baselineOf(ref);
    if (code == null && ref.kind === "demo") {
      // Prefetch missed (flaky network): fetch on demand instead of a dead end.
      try {
        code = await resolveBaseline(ref); // populates srcCache
        buildDemoCards(); // un-stick the "…" meta
      } catch {
        return toast("could not load that demo — check the connection");
      }
    }
    if (code == null) return toast("could not load that source");
    const isDemo = ref.kind === "demo";
    const baseName = isDemo
      ? manifest.find((d) => d.id === ref.id)?.title || ref.id
      : store.getSnippet(ref.id)?.name || "snippet";
    const snip = store.saveSnippet({
      name: store.uniqueName(`${baseName} copy`),
      code,
      basedOn: isDemo ? ref.id : store.getSnippet(ref.id)?.basedOn || null,
    });
    previews.copyPreview(refKey(ref), `snip:${snip.id}`);
    buildMineCards();
    switchTo({ kind: "snippet", id: snip.id });
    toast(`copied to “${snip.name}” — it's yours now`);
  }

  function deleteCard(ref) {
    if (ref.kind !== "snippet") return;
    if (state.ref?.kind === "snippet" && state.ref.id === ref.id) return remove();
    const snip = store.getSnippet(ref.id);
    if (!confirm(`Delete “${snip?.name}”? There is no undo.`)) return;
    store.deleteSnippet(ref.id);
    store.clearDraft(refKey(ref));
    previews.dropPreview(refKey(ref));
    buildMineCards();
    toast("deleted");
  }

  // --- switching --------------------------------------------------------------
  let switchSeq = 0;

  async function resolveBaseline(ref) {
    switch (ref.kind) {
      case "demo": {
        if (srcCache.has(ref.id)) return srcCache.get(ref.id);
        const r = await fetch(`demos/${ref.id}.py?b=${BUILD}`);
        if (!r.ok) throw new Error(`${r.status} loading demo ${ref.id}`);
        const text = await r.text();
        srcCache.set(ref.id, text);
        return text;
      }
      case "snippet": {
        const snip = store.getSnippet(ref.id);
        if (!snip) throw new Error("snippet not found");
        return snip.code;
      }
      case "badge": {
        const c = badgeCache.get(ref.name);
        // Only reachable from a live read (openBadgeApp) or a same-session hash
        // route; a cold #b/<name> deep-link has nothing cached yet.
        if (!c) throw new Error(`connect the badge and open “${ref.name}” from the drawer`);
        return c.source;
      }
      case "shared":
        return await store.decodeShare(ref.data);
      default:
        return NEW_TEMPLATE;
    }
  }

  async function switchTo(ref) {
    const token = ++switchSeq;
    let baseline;
    try {
      baseline = await resolveBaseline(ref);
    } catch (err) {
      console.warn(err);
      toast(
        ref.kind === "shared" ? "could not decode that share link" : `${err.message}`
      );
      if (state.ref) return; // stay where we are
      ref = { kind: "demo", id: manifest[0].id };
      baseline = await resolveBaseline(ref);
    }
    if (token !== switchSeq) return; // a newer switch overtook this one

    state.ref = ref;
    state.baseline = baseline;

    const draft = store.getDraft(refKey(ref));
    const restored = draft !== null && draft !== baseline;
    state.dirty = restored;
    if (draft !== null && !restored) store.clearDraft(refKey(ref));

    if (ref.kind === "demo") {
      nameInput.value = manifest.find((d) => d.id === ref.id)?.title || ref.id;
    } else if (ref.kind === "snippet") {
      nameInput.value = store.getSnippet(ref.id).name;
    } else if (ref.kind === "badge") {
      nameInput.value = ref.name;
    } else if (ref.kind === "shared") {
      nameInput.value = "shared code";
    } else {
      nameInput.value = "untitled";
    }

    // Compiled on-badge apps open view-only; everything else is editable.
    setEditable(provenanceOf(ref) !== "badge-ro");

    if (location.hash !== refHash(ref)) {
      suppressHash = refHash(ref);
      location.hash = refHash(ref);
    }

    setCode(restored ? draft : baseline);
    previews.setNowFromKey(refKey(ref));
    markActiveCard();
    updateToolbar();
    onTitle(currentName());
    if (restored) toast("restored unsaved edits — revert to discard");
  }

  // --- saving -------------------------------------------------------------------
  function save() {
    const code = getCode();
    const { ref } = state;
    if (ref.kind === "snippet") {
      const snip = store.saveSnippet({ id: ref.id, name: currentName(), code });
      state.baseline = code;
      state.dirty = false;
      store.clearDraft(refKey(ref));
      buildMineCards();
      updateToolbar();
      onTitle(snip.name);
      toast("saved");
      return;
    }
    // demo / new / shared: create a snippet from the buffer
    const demoTitle =
      ref.kind === "demo"
        ? manifest.find((d) => d.id === ref.id)?.title || ref.id
        : null;
    const base = demoTitle ? `${demoTitle} remix` : currentName();
    const snip = store.saveSnippet({
      name: store.uniqueName(base),
      code,
      basedOn: ref.kind === "demo" ? ref.id : null,
    });
    previews.copyPreview(refKey(ref), `snip:${snip.id}`);
    store.clearDraft(refKey(ref));
    state.ref = { kind: "snippet", id: snip.id };
    state.baseline = code;
    state.dirty = false;
    nameInput.value = snip.name;
    suppressHash = refHash(state.ref);
    location.hash = refHash(state.ref);
    buildMineCards();
    updateToolbar();
    onTitle(snip.name);
    toast(`saved as “${snip.name}” — it's yours now`);
  }

  // What a fork of the current buffer is "based on" (for lineage + reuse) and
  // the human name it forks under.
  function forkTargets() {
    const ref = state.ref;
    if (ref.kind === "demo") {
      return { originId: ref.id, baseName: manifest.find((d) => d.id === ref.id)?.title || ref.id };
    }
    if (ref.kind === "badge") {
      return { originId: ref.name, baseName: badgeCache.get(ref.name)?.meta?.name || ref.name };
    }
    if (ref.kind === "snippet") {
      return { originId: store.getSnippet(ref.id)?.basedOn || null, baseName: currentName() };
    }
    return { originId: null, baseName: currentName() };
  }

  // Fork the current buffer into a local program. For a buffer with a known
  // origin (a sample or a badge app) this reuses the single "{origin} (my copy)"
  // entry rather than stacking copies; for anything else it makes a fresh copy.
  function forkBuffer(code, { announce = true } = {}) {
    const fromKey = refKey(state.ref);
    const { originId, baseName } = forkTargets();
    const desiredName = originId
      ? `${baseName} (my copy)`
      : store.uniqueName(`${baseName} copy`);
    let snip = originId
      ? store.listSnippets().find((s) => s.basedOn === originId && s.name === desiredName)
      : null;
    if (snip) {
      snip = store.saveSnippet({ id: snip.id, name: snip.name, code });
    } else {
      snip = store.saveSnippet({ name: desiredName, code, basedOn: originId });
    }
    previews.copyPreview(fromKey, `snip:${snip.id}`);
    store.clearDraft(fromKey); // the origin keeps no draft; edits live in the fork now
    setEditable(true); // a compiled-app buffer forks into an editable snippet
    state.ref = { kind: "snippet", id: snip.id };
    state.baseline = code;
    state.dirty = false;
    nameInput.value = snip.name;
    suppressHash = refHash(state.ref);
    location.hash = refHash(state.ref);
    buildMineCards();
    updateToolbar();
    onTitle(snip.name);
    if (announce) toast(`copied to “${snip.name}” — it's yours now`);
    return snip;
  }

  function fork() {
    forkBuffer(getCode());
  }

  function remove() {
    if (state.ref.kind !== "snippet") return;
    const snip = store.getSnippet(state.ref.id);
    if (!confirm(`Delete “${snip?.name}”? There is no undo.`)) return;
    store.deleteSnippet(state.ref.id);
    store.clearDraft(refKey(state.ref));
    previews.dropPreview(refKey(state.ref));
    buildMineCards();
    const back = snip?.basedOn && manifest.some((d) => d.id === snip.basedOn)
      ? snip.basedOn
      : manifest[0].id;
    switchTo({ kind: "demo", id: back });
    toast("deleted");
  }

  function revert() {
    store.clearDraft(refKey(state.ref));
    state.dirty = false;
    if (state.ref.kind === "snippet") nameInput.value = getSnippetName(); // undo a rename too
    setCode(state.baseline);
    updateToolbar();
    toast("back to the saved version");
  }

  // --- on the badge -------------------------------------------------------------
  //
  // The drawer's third section reads /apps off the physical badge and pulls an
  // app into the editor as a `badge` ref. Edits run live in the sim; "Save to
  // badge" writes the source back over USB and reboots (badge.js owns the modal
  // + serial session). Everything here is gated on badge (the ops from badge.js)
  // being wired up and WebSerial being available.

  let badgeOpen = false;
  let badgeApps = null; // null = not read yet this session; [] = read, none found

  function setBadgeOpen(open) {
    badgeOpen = open;
    $("#badge-chevron").textContent = open ? "▾" : "▸";
    $("#btn-badge-sec").setAttribute("aria-expanded", String(open));
    $("#badge-list").hidden = !open;
    if (open) renderBadgeSection();
  }

  function renderBadgeSection() {
    const box = $("#badge-list");
    box.textContent = "";
    if (!badge?.supported()) {
      const note = document.createElement("p");
      note.className = "badge-note";
      note.textContent =
        "Editing apps on the badge needs WebSerial — Chrome or Edge on a computer.";
      box.appendChild(note);
      $("#badge-count").textContent = "";
      return;
    }
    if (badgeApps == null) {
      const cta = document.createElement("button");
      cta.className = "badge-cta";
      cta.innerHTML =
        `⟳ Read apps from badge` +
        `<span class="badge-cta-sub">Pauses the badge briefly, lists /apps, then resumes.</span>`;
      cta.addEventListener("click", readAppsFromBadge);
      box.appendChild(cta);
      $("#badge-count").textContent = "";
      return;
    }
    if (!badgeApps.length) {
      const p = document.createElement("p");
      p.className = "badge-note";
      p.textContent = "No user apps found in /apps on the badge.";
      box.appendChild(p);
    } else {
      for (const a of badgeApps) box.appendChild(makeBadgeCard(a));
    }
    const re = document.createElement("button");
    re.className = "badge-reread";
    re.textContent = "⟳ re-read from badge";
    re.addEventListener("click", readAppsFromBadge);
    box.appendChild(re);
    $("#badge-count").textContent = String(badgeApps.length);
    markActiveCard();
  }

  async function readAppsFromBadge() {
    try {
      badgeApps = await badge.readApps();
    } catch {
      return; // cancelled, or the dialog is showing the error
    }
    renderBadgeSection();
  }

  function makeBadgeCard(a) {
    const mpy = !a.py && a.mpy;
    const ref = { kind: "badge", name: a.name, mpy };
    const card = document.createElement("div");
    card.className = "card";
    card.dataset.key = refKey(ref);
    const version = a.meta?.version ? ` · v${a.meta.version}` : "";
    card.dataset.search = a.name.toLowerCase();

    const thumb = document.createElement("div");
    thumb.className = "thumb";
    previews.bindThumb(thumb, refKey(ref));

    const text = document.createElement("div");
    text.className = "card-text";
    const nameEl = document.createElement("div");
    nameEl.className = "card-name";
    nameEl.textContent = a.meta?.name || a.name;
    const tag = document.createElement("span");
    tag.className = "card-tag";
    tag.textContent = "on badge";
    nameEl.appendChild(tag);
    if (mpy) {
      const lock = document.createElement("span");
      lock.className = "card-lock";
      lock.textContent = "🔒";
      lock.title = "compiled (.mpy) — read-only";
      nameEl.appendChild(lock);
    }
    const metaEl = document.createElement("div");
    metaEl.className = "card-meta";
    metaEl.textContent = `${(a.size / 1024).toFixed(1)} KB${version}`;
    text.append(nameEl, metaEl);

    card.append(thumb, text);
    card.tabIndex = 0;
    card.setAttribute("role", "button");
    card.setAttribute("aria-label", `open ${a.name} from the badge`);
    const pick = () => pickBadgeApp(a);
    card.addEventListener("click", pick);
    card.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter" && ev.key !== " ") return;
      if (ev.target !== card) return;
      ev.preventDefault();
      pick();
    });
    return card;
  }

  async function pickBadgeApp(a) {
    const mpy = !a.py && a.mpy;
    if (mpy) {
      // Compiled: there's no source to fetch. Open a read-only placeholder that
      // explains why and points at "save a copy locally".
      const placeholder =
        `# ${a.name} — compiled app (app.mpy)\n#\n` +
        `# Its Python source isn't stored on the badge, so it can't be shown or\n` +
        `# edited here. Use "save a copy locally" to start your own version.\n`;
      openBadgeApp({ name: a.name, source: placeholder, mpy: true, meta: a.meta });
      onPicked?.();
      return;
    }
    let source;
    try {
      source = await badge.readApp(a.name);
    } catch {
      return; // cancelled, or the dialog is showing the error
    }
    openBadgeApp({ name: a.name, source, mpy: false, meta: a.meta });
    onPicked?.();
  }

  // Load an app pulled from the badge into the editor as a `badge` ref.
  function openBadgeApp({ name, source, mpy = false, meta }) {
    badgeCache.set(name, { source, mpy, meta });
    switchTo({ kind: "badge", name, mpy });
  }

  async function saveToBadge() {
    if (state.ref.kind !== "badge" || !badge) return;
    const name = state.ref.name;
    const code = getCode();
    try {
      await badge.saveToBadge(name, code);
    } catch {
      return; // cancelled, or the dialog is showing the error
    }
    // The badge now holds this source: it's the new baseline (dirty clears).
    const c = badgeCache.get(name) || {};
    badgeCache.set(name, { ...c, source: code });
    state.baseline = code;
    state.dirty = false;
    store.clearDraft(refKey(state.ref));
    updateToolbar();
    toast(`saved to the badge — /apps/${name}/app.py`);
  }

  $("#btn-badge-sec").addEventListener("click", () => setBadgeOpen(!badgeOpen));

  // --- menu actions ---------------------------------------------------------------
  const menu = $("#lib-menu");
  const closeMenu = () => menu.removeAttribute("open");
  document.addEventListener("pointerdown", (ev) => {
    if (menu.hasAttribute("open") && !menu.contains(ev.target)) closeMenu();
  });
  // The dropdown is position:fixed (the toolbar is an overflow-x scroll
  // container that would clip an absolute child) — anchor it on open.
  menu.addEventListener("toggle", () => {
    if (!menu.open) return;
    const r = menu.querySelector("summary").getBoundingClientRect();
    const items = menu.querySelector(".menu-items");
    items.style.top = `${r.bottom + 4}px`;
    items.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
  });

  function slug(name) {
    return (
      name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") ||
      "snippet"
    );
  }

  function download(filename, data, type = "text/x-python") {
    const a = document.createElement("a");
    const blob = data instanceof Blob ? data : new Blob([data], { type });
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
  }

  $("#menu-download").addEventListener("click", () => {
    closeMenu();
    download(`${slug(currentName())}.py`, getCode());
  });

  menuFork.addEventListener("click", () => {
    closeMenu();
    fork();
  });

  menuDelete.addEventListener("click", () => {
    closeMenu();
    remove();
  });

  // Backup = a real zip of .py files you can open anywhere, plus a
  // snippets.json manifest so importing it back is lossless (ids, names,
  // dates, basedOn survive).
  $("#menu-export").addEventListener("click", () => {
    closeMenu();
    const snippets = store.listSnippets();
    if (!snippets.length) return toast("no snippets to back up yet");
    const used = new Set();
    const files = snippets.map((s) => {
      const base = slug(s.name);
      let name = `${base}.py`;
      for (let n = 2; used.has(name); n++) name = `${base}-${n}.py`;
      used.add(name);
      return { name, text: s.code, at: s.updatedAt || s.createdAt };
    });
    files.push({ name: "snippets.json", text: store.exportAll() });
    download(
      `tildagon-snippets-${new Date().toISOString().slice(0, 10)}.zip`,
      makeZip(files)
    );
    toast(`backed up ${snippets.length} snippet${snippets.length === 1 ? "" : "s"}`);
  });


  // --- wiring ------------------------------------------------------------------
  saveBtn.addEventListener("click", save);
  revertBtn.addEventListener("click", revert);
  // "✎ edit a copy" (sample) / "✎ save a copy locally" (compiled) / "save a copy
  // locally" (badge) all fork the current buffer into a local program.
  editCopyBtn.addEventListener("click", fork);
  saveLocalBtn.addEventListener("click", fork);
  saveBadgeBtn.addEventListener("click", saveToBadge);

  nameInput.addEventListener("input", () => updateToolbar());
  nameInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      nameInput.blur();
      if (state.ref.kind === "snippet") save();
    }
  });

  window.addEventListener("keydown", (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === "s") {
      ev.preventDefault();
      save();
    }
  });

  let suppressHash = null;
  window.addEventListener("hashchange", () => {
    if (location.hash === suppressHash) {
      suppressHash = null;
      return;
    }
    const ref = parseHash(location.hash, manifest);
    if (ref && refKey(ref) !== refKey(state.ref ?? { kind: "new" })) switchTo(ref);
    else if (ref && ref.kind === "shared") switchTo(ref); // new payload, same kind
  });

  if (!store.storageIsPersistent()) {
    toast("heads-up: localStorage is unavailable — snippets won't survive this tab");
  }

  buildDemoCards();
  buildMineCards();
  await switchTo(
    parseHash(location.hash, manifest) || { kind: "demo", id: manifest[0].id }
  );
  // Demo sizes (and duplicate/pregen sources) arrive shortly after first
  // paint; rebuild the demo cards once they're in.
  prefetchDone.then(() => buildDemoCards());

  return {
    // editor change hook: dirty tracking + draft autosave + size badge
    onCodeChanged(src) {
      if (!state.ref) return;
      // Transparent fork-on-first-edit: the moment you change a pristine sample
      // you're editing your own copy, not the bundled original.
      if (provenanceOf(state.ref) === "sample" && src !== state.baseline) {
        forkBuffer(src, { announce: false });
        toast("made your own copy — your edits are saved here now");
        return;
      }
      const dirty = src !== state.baseline;
      if (dirty !== state.dirty) {
        state.dirty = dirty;
        updateToolbar();
      } else {
        updateSize(src);
      }
      if (dirty) store.setDraft(refKey(state.ref), src);
      else store.clearDraft(refKey(state.ref));
    },
    currentName,
    currentKey: () => (state.ref ? refKey(state.ref) : null),
    switchTo,
    save,
    // On-badge hooks (used by app.js wiring + headless QA).
    openBadgeApp,
    saveToBadge,
    readAppsFromBadge,
    openBadgeSection: () => setBadgeOpen(true),
    // Should a live capture be cached under this key? User scripts always;
    // an UNMODIFIED demo is covered by its bundled preview.png, so caching a
    // duplicate would only bloat localStorage (and go stale if the shipped
    // demo is ever updated).
    wantsCapture({ key, hash }) {
      if (!key.startsWith("demo:")) return true;
      const src = srcCache.get(key.slice(5));
      return src == null || previews.hashSrc(src) !== hash;
    },
    // What the preview pre-generator should run — USER scripts only: every
    // snippet, plus demos the user has draft-edited (as the editor would
    // open them). Pristine demos ship their previews with the site.
    async getPregenItems() {
      await prefetchDone;
      const items = [];
      for (const d of manifest) {
        const key = `demo:${d.id}`;
        const draft = store.getDraft(key);
        if (draft != null && draft !== srcCache.get(d.id)) {
          items.push({ key, src: draft, hash: previews.hashSrc(draft) });
        }
      }
      for (const s of store.listSnippets()) {
        const key = `snip:${s.id}`;
        const src = store.getDraft(key) ?? s.code;
        items.push({ key, src, hash: previews.hashSrc(src) });
      }
      return items;
    },
    // Maintainer hook: the shipped demo sources, for renderPreviewPack()
    // (regenerates the committed livecoding-web/<name>/preview.png files).
    demoSources: () =>
      manifest
        .map((d) => ({ id: d.id, src: srcCache.get(d.id) }))
        .filter((x) => x.src),
    state, // for QA
  };
}
