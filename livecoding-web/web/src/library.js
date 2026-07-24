// library.js — the programs drawer and your snippets: cards, the
// name/save toolbar, hash routing, and the never-lose-work draft flow.
//
// What's on screen is always one of:
//   demo     source shipped with the site (#tixy). Typing transparently forks
//            it into a local snippet; the shipped demo itself never changes.
//   snippet  yours, in localStorage (#s/<id>). Save overwrites, fork copies.
//   new      a fresh template (#new). Saving creates the snippet.
//   shared   code carried entirely in the URL (#gz/<deflate+base64url>).
//
// Edits to an owned program are autosaved immediately as a draft keyed by that
// program, so closing the tab mid-edit loses nothing. A sample's first edit is
// promoted straight into an owned snippet rather than leaving a sample draft.
//
// The drawer lists every demo and every snippet as a card: captured-frame
// thumbnail (previews.js), name, "size · date" meta, and flash / duplicate /
// delete quick actions. A search box filters both sections by name.

import * as store from "./store.js";
import * as previews from "./previews.js";
import { makeZip } from "./zipfile.js";
import { EEPROM_BUDGET, hashText, slimPython, utf8Length } from "./source.js";
import {
  MAIN_FILE,
  parseBundle,
  listFiles,
  cModules,
  badgePyFiles,
  mainSource,
} from "./files.js";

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
const refKey = (ref) =>
  ref.kind === "demo" ? `demo:${ref.id}`
  : ref.kind === "snippet" ? `snip:${ref.id}`
  : ref.kind === "badge" ? `badge:${ref.name}`
  : ref.kind === "shared" ? `shared:${hashText(ref.data)}`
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

// Bundle-aware size caption: what the badge-bound Python would weigh.
const slimKb = (src) => {
  const total = badgePyFiles(parseBundle(src)).reduce(
    (n, f) => n + utf8Length(slimPython(f.text)),
    0
  );
  return `${(total / 1024).toFixed(1)} KB`;
};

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
  onReverted,
  setEditable = () => {},
  badge = null, // the on-badge ops from badge.js (readApps/readApp/saveToBadge)
  getNativeArtifacts = () => ({ needed: false, files: [] }),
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
  const nativeArtifacts = getNativeArtifacts;

  // Source pulled from (or last written to) the badge this session, keyed by app
  // name. switchTo()/resolveBaseline() read from here rather than re-hitting the
  // device — a badge read is an explicit, progress-tracked action, never silent.
  const badgeCache = new Map(); // name -> { source, mpy, meta }
  let badgeSavePending = false;

  // The current buffer's provenance drives the toolbar chip and action buttons.
  // It is derived from ref.kind (+ a snippet's basedOn lineage).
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
  // something to run. ~50 KB total, same-origin, cached. Multi-file demos
  // (entry.files) ship a canonical bundle JSON instead of a bare .py — kept
  // as TEXT: bundle strings are compared byte-wise for dirty tracking.
  const demoUrl = (d) => `demos/${d.id}.${d.files ? "json" : "py"}?b=${BUILD}`;
  const srcCache = new Map();
  const prefetchDone = Promise.allSettled(
    manifest.map((d) =>
      fetch(demoUrl(d))
        .then((r) => (r.ok ? r.text() : Promise.reject(new Error(`${r.status}`))))
        .then((text) => srcCache.set(d.id, text))
    )
  );

  // --- toolbar elements ------------------------------------------------------
  const nameInput = $("#snip-name");
  const saveBtn = $("#btn-save");
  const revertBtn = $("#btn-revert");
  const saveLocalBtn = $("#btn-save-local"); // badge: fork into My programs
  const saveBadgeBtn = $("#btn-save-badge"); // badge: write back over USB
  const provChip = $("#prov-chip");
  const sizeBadge = $("#size-badge");
  const msgEl = $("#toolbar-msg");
  const menuDownload = $("#menu-download");
  const menuFork = $("#menu-fork");
  const menuDelete = $("#menu-delete");
  const menuProgramDivider = $("#menu-program-divider");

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

    // Revert belongs to owned programs and source-backed badge apps. Samples
    // fork on first edit; new/shared buffers save as programs; mpy cannot edit.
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

    // badge: fork-locally (neutral) beside save-to-badge (amber primary).
    saveLocalBtn.hidden = prov !== "badge";
    saveBadgeBtn.hidden = prov !== "badge";
    saveBadgeBtn.disabled = badgeSavePending;

    // A compiled app's placeholder is useful context, not source that can be
    // downloaded or duplicated into a working program.
    menuDownload.hidden = prov === "badge-ro";
    menuFork.hidden = prov === "badge-ro";
    menuProgramDivider.hidden = prov === "badge-ro";
    menuDelete.hidden = !isSnippet;
    sizeBadge.hidden = prov === "badge-ro";
    if (!sizeBadge.hidden) updateSize(getCode());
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
    } else if (prov === "badge") {
      cls = "badge";
      html = `<span class="prov-dot"></span>on the badge · /apps/${esc(ref.name)}`;
      title = "an app installed on your badge, edited over USB";
    } else if (prov === "badge-ro") {
      cls = "badge-ro";
      html = `on the badge · compiled (.mpy)`;
      title = "compiled app — its source isn't on the device";
    }
    provChip.hidden = !cls;
    provChip.className = cls;
    provChip.innerHTML = html;
    provChip.title = title;
  }

  function getSnippetName() {
    return state.ref.kind === "snippet"
      ? store.getSnippet(state.ref.id)?.name
      : null;
  }

  function updateSize(src) {
    // src is a project bundle. What lands on a badge is the slimmed Python
    // that belongs there (app.py + real modules, not C-module fallbacks) —
    // compiled .mpy artifacts are added by the build step and counted at
    // flash time, once their real size is known.
    const files = parseBundle(src);
    const pyFiles = badgePyFiles(files);
    const slim = pyFiles.reduce(
      (total, f) => total + utf8Length(slimPython(f.text)),
      0
    );
    const nativeCount = cModules(files).length;
    sizeBadge.textContent =
      `${(slim / 1024).toFixed(1)} KB` +
      (nativeCount ? ` +${nativeCount}C` : "");
    const over = slim > EEPROM_BUDGET;
    const warn = !over && slim > EEPROM_BUDGET * 0.85;
    sizeBadge.classList.toggle("over", over);
    sizeBadge.classList.toggle("warn", warn);
    sizeBadge.title =
      `${slim} bytes of Python after comments are stripped (as flashed to a` +
      ` hexpansion EEPROM; ~${EEPROM_BUDGET} fit).` +
      (nativeCount
        ? ` Plus ${nativeCount} C module${nativeCount === 1 ? "" : "s"},` +
          ` compiled size counted at flash time.`
        : "") +
      (over ? " TOO BIG to flash — trim it." : "");
  }

  // --- gallery cards -----------------------------------------------------------
  let searchQuery = "";

  function makeAction(cls, glyph, title, onClick) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = cls;
    b.textContent = glyph;
    b.title = title;
    b.setAttribute("aria-label", title);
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

    const thumb = document.createElement("span");
    thumb.className = "thumb";
    previews.bindThumb(thumb, key);

    const text = document.createElement("span");
    text.className = "card-text";
    const nameEl = document.createElement("span");
    nameEl.className = "card-name";
    nameEl.textContent = name;
    const metaEl = document.createElement("span");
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

    const pick = async () => {
      if (await switchTo(ref)) onPicked?.();
    };
    const open = document.createElement("button");
    open.type = "button";
    open.className = "card-open";
    open.setAttribute("aria-label", `open ${name}`);
    if (title) open.title = title;
    open.addEventListener("click", pick);
    open.append(thumb, text);
    card.append(open, actions);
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
    // A sample-only search has no preceding visible section, so its divider
    // would otherwise float above the first result as an orphan rule.
    $("#samples-divider").hidden = !showSamples || (Boolean(q) && !mineShown);
  }

  $("#gallery-search").addEventListener("input", (ev) => {
    searchQuery = ev.target.value;
    applyFilter();
  });

  $("#btn-samples").addEventListener("click", () => setSamplesOpen(!samplesOpen, true));

  // --- card quick actions ---------------------------------------------------------
  function baselineOf(ref) {
    if (ref.kind === "demo") return srcCache.get(ref.id) ?? null;
    if (ref.kind === "snippet") return store.snippetBundle(store.getSnippet(ref.id));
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
  let suppressHash = null;

  function normalizeRef(ref) {
    if (ref.kind !== "badge") return ref;
    const cached = badgeCache.get(ref.name);
    return cached ? { ...ref, mpy: Boolean(cached.mpy) } : ref;
  }

  function restoreCurrentHash() {
    if (!state.ref) return;
    const hash = refHash(state.ref);
    if (location.hash === hash) return;
    // Repair an invalid/failed route in place. Assigning location.hash here
    // would add the bad hash to Back history again and create a navigation loop.
    history.replaceState(history.state, "", hash);
  }

  async function resolveBaseline(ref) {
    switch (ref.kind) {
      case "demo": {
        if (srcCache.has(ref.id)) return srcCache.get(ref.id);
        const entry = manifest.find((d) => d.id === ref.id);
        const r = await fetch(demoUrl(entry || { id: ref.id }));
        if (!r.ok) throw new Error(`${r.status} loading demo ${ref.id}`);
        const text = await r.text();
        srcCache.set(ref.id, text);
        return text;
      }
      case "snippet": {
        const snip = store.getSnippet(ref.id);
        if (!snip) throw new Error("snippet not found");
        return store.snippetBundle(snip);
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
      // Hash routes carry only the badge app's name. Recover whether it was a
      // compiled-only app from the source cache populated when it was opened.
      ref = normalizeRef(ref);
      baseline = await resolveBaseline(ref);
    } catch (err) {
      if (token !== switchSeq) return false; // a newer switch overtook this one
      console.warn(err);
      toast(
        ref.kind === "shared" ? "could not decode that share link" : `${err.message}`
      );
      if (state.ref) {
        // A failed hash navigation must not leave the URL claiming a document
        // that the editor could not load.
        restoreCurrentHash();
        return false;
      }
      ref = { kind: "demo", id: manifest[0].id };
      baseline = await resolveBaseline(ref);
    }
    if (token !== switchSeq) return false; // a newer switch overtook this one

    state.ref = ref;
    state.baseline = baseline;

    // Compiled apps have no editable source. Ignore a same-name draft while
    // showing their placeholder, but preserve it in case source returns later.
    const compiled = provenanceOf(ref) === "badge-ro";
    const draft = compiled ? null : store.getDraft(refKey(ref));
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
    setEditable(!compiled);

    if (location.hash !== refHash(ref)) {
      suppressHash = refHash(ref);
      location.hash = refHash(ref);
    }

    setCode(restored ? draft : baseline, {
      // A compiled app has no executable source here: its buffer is only an
      // explanatory placeholder and must not be sent to the emulator.
      run: !compiled,
    });
    markActiveCard();
    updateToolbar();
    onTitle(currentName());
    if (restored && state.dirty) toast("restored unsaved edits — revert to discard");
    return true;
  }

  // --- saving -------------------------------------------------------------------
  function save() {
    if (!state.ref) return;
    const { ref } = state;
    if (ref.kind === "badge") {
      if (ref.mpy) {
        toast("compiled app — source unavailable");
        return;
      }
      return saveToBadge();
    }
    const code = getCode();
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

  // What a fork of the current buffer is based on (for lineage), and the human
  // name it forks under.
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

  // Fork the current buffer into a new local program. Never reuse an older fork:
  // silently overwriting it would lose work merely because the origins match.
  function forkBuffer(code, { announce = true } = {}) {
    const fromKey = refKey(state.ref);
    const { originId, baseName } = forkTargets();
    const desiredName = originId
      ? `${baseName} (my copy)`
      : `${baseName} copy`;
    const snip = store.saveSnippet({
      name: store.uniqueName(desiredName),
      code,
      basedOn: originId,
    });
    previews.copyPreview(fromKey, `snip:${snip.id}`);
    store.clearDraft(fromKey); // the origin keeps no draft; edits live in the fork now
    setEditable(true); // every local copy is editable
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
    onReverted?.();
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
    const restoreListFocus = $("#badge-list").contains(document.activeElement);
    try {
      badgeApps = await badge.readApps();
    } catch {
      return; // cancelled, or the dialog is showing the error
    }
    renderBadgeSection();
    if (restoreListFocus && !$("#drawer").hidden && badgeOpen) {
      $("#badge-list .badge-reread")?.focus({ preventScroll: true });
    }
  }

  function makeBadgeCard(a) {
    const mpy = !a.py && a.mpy;
    const ref = { kind: "badge", name: a.name, mpy };
    const card = document.createElement("div");
    card.className = "card";
    card.dataset.key = refKey(ref);
    const version = a.meta?.version ? ` · v${a.meta.version}` : "";

    const thumb = document.createElement("span");
    thumb.className = "thumb";
    previews.bindThumb(thumb, refKey(ref));

    const text = document.createElement("span");
    text.className = "card-text";
    const nameEl = document.createElement("span");
    nameEl.className = "card-name";
    nameEl.textContent = a.meta?.name || a.name;
    if (mpy) {
      const format = document.createElement("span");
      format.className = "card-format";
      format.textContent = "mpy";
      format.title = "compiled app — source unavailable";
      nameEl.appendChild(format);
    }
    const metaEl = document.createElement("span");
    metaEl.className = "card-meta";
    metaEl.textContent = `${(a.size / 1024).toFixed(1)} KB${version}`;
    text.append(nameEl, metaEl);

    const open = document.createElement("button");
    open.type = "button";
    open.className = "card-open";
    open.setAttribute(
      "aria-label",
      mpy
        ? `open ${a.name} from the badge; compiled source unavailable`
        : `open ${a.name} from the badge`
    );
    const pick = () => pickBadgeApp(a);
    open.addEventListener("click", pick);
    open.append(thumb, text);
    card.append(open);
    return card;
  }

  async function pickBadgeApp(a) {
    const mpy = !a.py && a.mpy;
    if (mpy) {
      // Compiled: there is no source to fetch, so show a short explanation in
      // a view-only buffer instead of pretending the placeholder can run.
      const placeholder =
        `# ${a.name} — compiled app (app.mpy)\n#\n` +
        `# Its Python source isn't stored on the badge, so it can't be shown or\n` +
        `# edited here.\n`;
      openBadgeApp({ name: a.name, source: placeholder, mpy: true, meta: a.meta });
      onPicked?.();
      return;
    }
    const switchToken = switchSeq;
    let source;
    try {
      source = await badge.readApp(a.name);
    } catch {
      return; // cancelled, or the dialog is showing the error
    }
    if (switchToken !== switchSeq) return;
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
    if (state.ref.mpy) {
      toast("compiled app — source unavailable");
      return;
    }
    if (badgeSavePending) return;
    const name = state.ref.name;
    const code = getCode();
    const projectFiles = parseBundle(code);
    const native = nativeArtifacts();
    if (native.needed && !native.files) {
      // Writing just the Python would leave the app importing a module that
      // isn't there. The build bar under the file tabs owns compilation.
      toast("build the C modules first — press “build for badge” under the file tabs");
      return;
    }
    badgeSavePending = true;
    updateToolbar();
    try {
      await badge.saveToBadge(name, [
        ...badgePyFiles(projectFiles).map(({ name: path, text }) => ({ path, text })),
        ...(native.files || []).map((f) => ({ path: f.path, bytes: f.bytes })),
      ]);
    } catch {
      return; // cancelled, or the dialog is showing the error
    } finally {
      badgeSavePending = false;
      updateToolbar();
    }
    // The badge now holds this source: it's the new baseline (dirty clears).
    const c = badgeCache.get(name) || {};
    badgeCache.set(name, { ...c, source: code, mpy: false });
    // Browser navigation can still replace the document while a modal serial
    // operation is finishing. Never apply this app's baseline to another ref.
    if (state.ref.kind === "badge" && state.ref.name === name && !state.ref.mpy) {
      state.baseline = code;
      state.dirty = getCode() !== code;
      if (!state.dirty) store.clearDraft(refKey(state.ref));
      updateToolbar();
    }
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
    // Firefox may not have consumed the object URL by the time click() returns.
    // Revoke on the next task instead of intermittently cancelling the download.
    setTimeout(() => URL.revokeObjectURL(a.href), 0);
  }

  menuDownload.addEventListener("click", () => {
    closeMenu();
    const files = parseBundle(getCode());
    const names = listFiles(files);
    if (names.length === 1) {
      download(`${slug(currentName())}.py`, mainSource(files));
      return;
    }
    // Multi-file project: a zip holding the real file tree (app.py,
    // native/*.c, fallbacks) — the downloadable "project source". Compiled
    // .mpy artifacts ride along when built (ready to mpremote-copy), and are
    // trivially regenerated from the C sources next to them.
    const zipped = names.map((name) => ({ name, text: files[name] }));
    const native = nativeArtifacts();
    for (const f of native.files || []) {
      zipped.push({ name: f.fname, bytes: f.bytes });
    }
    download(`${slug(currentName())}.zip`, makeZip(zipped));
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
    const files = [];
    for (const s of snippets) {
      const base = slug(s.name);
      let name = `${base}.py`;
      for (let n = 2; used.has(name); n++) name = `${base}-${n}.py`;
      used.add(name);
      const at = s.updatedAt || s.createdAt;
      files.push({ name, text: s.code, at });
      // Multi-file projects: extra files under a folder named like the .py,
      // so a backup opens as a sensible tree anywhere. snippets.json is what
      // makes reimport lossless either way.
      for (const [extra, text] of Object.entries(s.files || {})) {
        files.push({ name: `${name.replace(/\.py$/, "")}/${extra}`, text, at });
      }
    }
    files.push({ name: "snippets.json", text: store.exportAll() });
    // (snippets.json is what "restore from a backup…" reads back.)
    download(
      `tildagon-snippets-${new Date().toISOString().slice(0, 10)}.zip`,
      makeZip(files)
    );
    toast(`backed up ${snippets.length} snippet${snippets.length === 1 ? "" : "s"}`);
  });


  // Restore = pick the snippets.json out of a backup zip (or the zip's
  // sibling file) and merge it: existing ids are never overwritten, name
  // collisions get a suffix. C-module projects come back files and all.
  $("#menu-import")?.addEventListener("click", () => {
    closeMenu();
    const picker = document.createElement("input");
    picker.type = "file";
    picker.accept = ".json,application/json";
    picker.addEventListener("change", async () => {
      const file = picker.files?.[0];
      if (!file) return;
      try {
        const { added, skipped } = store.importAll(await file.text());
        buildMineCards();
        toast(
          added
            ? `restored ${added} program${added === 1 ? "" : "s"}` +
              (skipped ? ` (${skipped} already here)` : "")
            : "nothing new in that backup"
        );
      } catch (err) {
        toast(String(err?.message || err));
      }
    });
    picker.click();
  });

  // --- wiring ------------------------------------------------------------------
  saveBtn.addEventListener("click", save);
  revertBtn.addEventListener("click", revert);
  // Source-backed badge apps can be forked locally without changing the badge.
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

  window.addEventListener("hashchange", () => {
    if (location.hash === suppressHash) {
      suppressHash = null;
      return;
    }
    const ref = parseHash(location.hash, manifest);
    if (!ref) {
      restoreCurrentHash();
    } else if (refKey(ref) !== refKey(state.ref ?? { kind: "new" })) {
      switchTo(ref);
    } else if (ref.kind === "shared") {
      switchTo(ref); // new payload, same kind
    }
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
        toast("saved as your own program");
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
    // snippet, plus any legacy demo drafts left by older editor versions.
    // Pristine demos ship their previews with the site.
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
