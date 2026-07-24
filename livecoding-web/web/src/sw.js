// sw.js — the editor's service worker: full offline + safe updates.
//
// Layout awareness: deployed, this file is promoted to the target ROOT
// (next to index.html) while every asset lives under the immutable
// builds/<BUILD_ID>/ namespace; locally (web/serve.py) everything is flat.
// build.sh injects the precache list with __ASSET_PREFIX__ = "" (flat), and
// the deploy script re-injects "builds/<BUILD_ID>/" before promoting to the
// root — the list itself is identical.
//
// Caches:
//   tlp-core-<BUILD_ID>   the complete build (app, Pyodide, firmware tree,
//                         demos, prebuilt natmods, fonts). Immutable; the
//                         whole cache is dropped when a new build activates.
//   tlp-toolchain-v1      the ~15 MB C toolchain (/toolchains/<version>/…).
//                         Versioned by URL, shared ACROSS app updates so a
//                         new build never re-downloads the compiler.
//
// Update flow: a new deploy changes this file's bytes (BUILD_ID below), the
// browser installs the new worker alongside the old one, and the page shows
// a "new version ready — reload" bar. Reloading (after SKIP_WAITING) swaps
// every asset atomically to the new builds/<id>/ namespace — there is never
// a mixed-version session.

const BUILD_ID = "__BUILD_ID__";
const ASSET_PREFIX = "__ASSET_PREFIX__"; // "" locally, "builds/<id>/" deployed
const CORE_CACHE = `tlp-core-${BUILD_ID}`;
const TOOLCHAIN_CACHE = "tlp-toolchain-v1";

// Scope-relative asset paths, injected by build.sh (everything in dist except
// this file and the entry points, which are cached at the root).
const ASSETS = __PRECACHE_MANIFEST__;

// Entry points live at the scope root in BOTH layouts.
const ROOT_FILES = ["./", "./index.html", "./build-info.json"];

const scopeUrl = (path) => new URL(path, self.registration.scope).href;

// The mutable entry points (index.html, build-info.json) live at a fixed URL
// and change every deploy, so they must be fetched bypassing the browser's
// HTTP cache — otherwise a stale copy from an earlier visit gets captured
// into this build's cache and served as the offline fallback.
const freshRequest = (url) => new Request(url, { cache: "reload" });

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CORE_CACHE);
      // Root entry points first (network-fresh): if the network dies
      // mid-install the next attempt restarts cleanly (install is atomic —
      // a partial cache is discarded with the failed worker).
      await Promise.all(
        ROOT_FILES.map(async (path) => {
          const resp = await fetch(freshRequest(scopeUrl(path)));
          if (!resp.ok) throw new Error(`precache ${path}: HTTP ${resp.status}`);
          await cache.put(scopeUrl(path), resp);
        })
      );
      // Immutable build assets: the default HTTP cache is fine (content is
      // content-addressed under builds/<id>/).
      await cache.addAll(ASSETS.map((p) => scopeUrl(ASSET_PREFIX + p)));
    })()
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) {
        if (name.startsWith("tlp-core-") && name !== CORE_CACHE) {
          await caches.delete(name);
        }
      }
      await self.clients.claim();
    })()
  );
});

self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") self.skipWaiting();
});

async function networkFirst(request, fallbackPath) {
  const cache = await caches.open(CORE_CACHE);
  try {
    // Bypass the HTTP cache for these always-fresh entry points, so a stale
    // browser-cached copy can neither be served nor poison the offline cache.
    const fresh = await fetch(fallbackPath ? freshRequest(request.url) : request);
    if (fresh.ok && fallbackPath) await cache.put(scopeUrl(fallbackPath), fresh.clone());
    return fresh;
  } catch (err) {
    const cached =
      (await cache.match(request, { ignoreSearch: true })) ||
      (fallbackPath && (await cache.match(scopeUrl(fallbackPath))));
    if (cached) return cached;
    throw err;
  }
}

async function cacheFirst(request, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(request, { ignoreSearch: true });
  if (hit) return hit;
  const fresh = await fetch(request);
  if (fresh.ok && fresh.type === "basic") {
    await cache.put(request, fresh.clone());
  }
  return fresh;
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return; // POST /native-build/compile etc.
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // The local compile service is a live endpoint, never cached.
  if (url.pathname.includes("/native-build/")) return;

  if (request.mode === "navigate") {
    event.respondWith(networkFirst(request, "./index.html"));
    return;
  }
  if (url.pathname.endsWith("/build-info.json")) {
    event.respondWith(networkFirst(request, "./build-info.json"));
    return;
  }
  // The C toolchain: immutable versioned path, cached once, kept across
  // app updates. This is what makes "build for badge" work offline.
  // EXCEPT its MANIFEST.json — that carries the runtimeValidated kill
  // switch and must stay fresh when online (cache is the offline fallback).
  if (url.pathname.includes("/toolchains/")) {
    if (url.pathname.endsWith("/MANIFEST.json")) {
      event.respondWith(
        (async () => {
          const cache = await caches.open(TOOLCHAIN_CACHE);
          try {
            const fresh = await fetch(request);
            if (fresh.ok) await cache.put(request, fresh.clone());
            return fresh;
          } catch (err) {
            const cached = await cache.match(request, { ignoreSearch: true });
            if (cached) return cached;
            throw err;
          }
        })()
      );
      return;
    }
    event.respondWith(cacheFirst(request, TOOLCHAIN_CACHE));
    return;
  }
  // Everything else in scope is build content: immutable, cache-first.
  event.respondWith(cacheFirst(request, CORE_CACHE));
});
