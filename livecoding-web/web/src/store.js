// store.js — where snippets live. Pure data, no DOM.
//
// Everything persists in localStorage:
//   tlp.snippets.v1   [{id, name, code, files?, basedOn, createdAt, updatedAt}, ...]
//   tlp.drafts.v1     {refKey: {code, files?, at}, ...}  unsaved buffers, autosaved
//
// Multi-file projects: `code` is always app.py (so editor versions that
// predate multi-file support still open the entry point), and `files` holds
// the OTHER project files as {name: text}. Snippet/draft payloads cross this
// module's API as bundle strings (see files.js) — the split into code+files
// happens here, so storage stays legible and legacy-safe.
//
// Drafts exist so the editor NEVER loses work: every edit lands immediately
// here, keyed by what was being edited ("demo:tixy", "snip:<id>", "new").
// Saving promotes the draft into a snippet and clears it.
//
// Legacy share links (#gz/<data>) hold a program in the URL as deflate-raw +
// base64url. The editor still decodes existing links, but no longer carries an
// unused link-generation path.

import { MAIN_FILE, makeBundle, parseBundle } from "./files.js";

// {code, files?} (storage shape) -> bundle string.
function bundleOfRecord(record) {
  const files = { [MAIN_FILE]: record.code };
  if (record.files && typeof record.files === "object" && !Array.isArray(record.files)) {
    for (const [name, text] of Object.entries(record.files)) {
      if (name !== MAIN_FILE && typeof text === "string") files[name] = text;
    }
  }
  return makeBundle(files);
}

// bundle string -> {code, files?} (storage shape; files omitted when empty).
function recordOfBundle(bundle) {
  const files = parseBundle(bundle);
  const extra = {};
  let count = 0;
  for (const [name, text] of Object.entries(files)) {
    if (name === MAIN_FILE) continue;
    extra[name] = text;
    count++;
  }
  const record = { code: files[MAIN_FILE] ?? "" };
  if (count) record.files = extra;
  return record;
}

const SNIPPETS_KEY = "tlp.snippets.v1";
const DRAFTS_KEY = "tlp.drafts.v1";
const MAX_DRAFTS = 30;

// localStorage can be unavailable (private mode, quota). Degrade to a
// same-API in-memory store and let the UI warn once. Reads still fall back to
// localStorage for keys the in-memory map never captured — otherwise a quota
// error mid-session would make already-saved snippets vanish from the UI even
// though they're safe on disk.
let storageBroken = false;
const memory = new Map();

function safeGet(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function readJson(key, fallback) {
  try {
    const raw = storageBroken
      ? (memory.has(key) ? memory.get(key) : safeGet(key))
      : localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, value) {
  const raw = JSON.stringify(value);
  try {
    if (!storageBroken) {
      localStorage.setItem(key, raw);
      return true;
    }
  } catch {
    storageBroken = true;
  }
  memory.set(key, raw);
  return false;
}

export function storageIsPersistent() {
  if (storageBroken) return false;
  try {
    localStorage.setItem("tlp.probe", "1");
    localStorage.removeItem("tlp.probe");
    return true;
  } catch {
    storageBroken = true;
    return false;
  }
}

// --- snippets ---------------------------------------------------------------

export function listSnippets() {
  const all = readJson(SNIPPETS_KEY, []);
  if (!Array.isArray(all)) return [];
  return all
    .filter(
      (snippet) =>
        snippet &&
        typeof snippet === "object" &&
        typeof snippet.id === "string" &&
        typeof snippet.name === "string" &&
        typeof snippet.code === "string"
    )
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

export function getSnippet(id) {
  return listSnippets().find((s) => s.id === id) || null;
}

// The full project of a snippet as a bundle string (see files.js). Callers
// that only want the entry point keep reading .code directly.
export function snippetBundle(snippet) {
  return snippet ? bundleOfRecord(snippet) : null;
}

function newId() {
  // 122 bits of randomness so a bulk import minting many ids in one tick can't
  // collide (a Date.now()+small-random scheme would, silently sharing ids).
  if (globalThis.crypto?.randomUUID) return "s" + crypto.randomUUID();
  return (
    "s" +
    Date.now().toString(36) +
    Math.floor(Math.random() * 36 ** 6).toString(36)
  );
}

// Create (no id) or update (existing id). `code` accepts a bundle string
// (multi-file projects split into code+files for storage). Returns the
// stored snippet.
export function saveSnippet({ id, name, code, basedOn }) {
  const all = listSnippets();
  const now = Date.now();
  const record = recordOfBundle(code);
  let snip = id ? all.find((s) => s.id === id) : null;
  if (snip) {
    snip.name = name;
    snip.code = record.code;
    if (record.files) snip.files = record.files;
    else delete snip.files;
    snip.updatedAt = now;
  } else {
    snip = {
      id: newId(),
      name,
      ...record,
      basedOn: basedOn || null,
      createdAt: now,
      updatedAt: now,
    };
    all.push(snip);
  }
  writeJson(SNIPPETS_KEY, all);
  return snip;
}

export function deleteSnippet(id) {
  writeJson(SNIPPETS_KEY, listSnippets().filter((s) => s.id !== id));
}

// Unique-ify "tixy remix" -> "tixy remix 2" against existing snippet names.
export function uniqueName(base) {
  const names = new Set(listSnippets().map((s) => s.name));
  if (!names.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base} ${n}`;
    if (!names.has(candidate)) return candidate;
  }
}

// --- drafts (autosaved unsaved buffers) --------------------------------------

export function getDraft(refKey) {
  const drafts = readJson(DRAFTS_KEY, {});
  if (!drafts || typeof drafts !== "object" || Array.isArray(drafts)) return null;
  const draft = drafts[refKey];
  return draft && typeof draft.code === "string" ? bundleOfRecord(draft) : null;
}

export function setDraft(refKey, code) {
  const stored = readJson(DRAFTS_KEY, {});
  const drafts = stored && typeof stored === "object" && !Array.isArray(stored)
    ? stored
    : {};
  drafts[refKey] = { ...recordOfBundle(code), at: Date.now() };
  const keys = Object.keys(drafts);
  if (keys.length > MAX_DRAFTS) {
    keys
      .sort((a, b) => drafts[a].at - drafts[b].at)
      .slice(0, keys.length - MAX_DRAFTS)
      .forEach((k) => delete drafts[k]);
  }
  writeJson(DRAFTS_KEY, drafts);
}

export function clearDraft(refKey) {
  const stored = readJson(DRAFTS_KEY, {});
  const drafts = stored && typeof stored === "object" && !Array.isArray(stored)
    ? stored
    : {};
  if (refKey in drafts) {
    delete drafts[refKey];
    writeJson(DRAFTS_KEY, drafts);
  }
}

// --- backup / restore ---------------------------------------------------------

export function exportAll() {
  // version 2: snippets may carry a `files` map ({name: text}) with the
  // project files beyond app.py. Version-1 importers that ignore it lose only
  // those extra files, never the entry point.
  return JSON.stringify(
    { format: "tildagon-playground-snippets", version: 2, exportedAt: new Date().toISOString(), snippets: listSnippets() },
    null,
    1
  );
}

// Restore snippets from an exportAll() backup (v1 or v2). Existing ids win —
// a restore never silently overwrites newer local work; colliding names get
// the usual " 2" suffix. Returns {added, skipped}.
export function importAll(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("not a snippets backup (invalid JSON)");
  }
  if (parsed?.format !== "tildagon-playground-snippets" || !Array.isArray(parsed.snippets)) {
    throw new Error("not a snippets backup (unexpected format)");
  }
  const existing = listSnippets();
  const byId = new Set(existing.map((s) => s.id));
  let added = 0;
  let skipped = 0;
  for (const s of parsed.snippets) {
    if (!s || typeof s.id !== "string" || typeof s.name !== "string" || typeof s.code !== "string") {
      skipped++;
      continue;
    }
    if (byId.has(s.id)) {
      skipped++;
      continue;
    }
    const record = { code: s.code };
    if (s.files && typeof s.files === "object" && !Array.isArray(s.files)) {
      const files = {};
      for (const [name, body] of Object.entries(s.files)) {
        if (typeof body === "string") files[name] = body;
      }
      if (Object.keys(files).length) record.files = files;
    }
    const all = listSnippets();
    all.push({
      id: s.id,
      name: uniqueName(s.name),
      ...record,
      basedOn: typeof s.basedOn === "string" ? s.basedOn : null,
      createdAt: Number(s.createdAt) || Date.now(),
      updatedAt: Number(s.updatedAt) || Date.now(),
    });
    writeJson(SNIPPETS_KEY, all);
    byId.add(s.id);
    added++;
  }
  return { added, skipped };
}

// --- share links ----------------------------------------------------------------

const b64urlDecode = (s) => {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
};

async function pump(bytes, stream) {
  const out = new Blob([bytes]).stream().pipeThrough(stream);
  return new Uint8Array(await new Response(out).arrayBuffer());
}

export async function decodeShare(data) {
  const bytes = await pump(
    b64urlDecode(data),
    new DecompressionStream("deflate-raw")
  );
  return new TextDecoder().decode(bytes);
}
