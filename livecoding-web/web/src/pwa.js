// pwa.js — service-worker registration, the update flow, and offline status.
//
// Registration is against location.href (the scope root), NOT document.baseURI
// — the deployed page rewrites baseURI into the immutable builds/<id>/
// namespace, while sw.js is promoted next to index.html at the root.
//
// Update UX: when a new deploy's worker finishes installing, a slim bar
// offers one action — reload. Clicking it tells the waiting worker to take
// over and reloads once control transfers, so the page and every asset flip
// to the new build together. A "check for updates" hook is exposed for the
// info dialog, and long-lived tabs re-check hourly.

const TOOLCHAIN_MANIFEST = "/toolchains/clang-xtensa-v1/MANIFEST.json";

export function initPwa({ onStatus = () => {} } = {}) {
  const bar = document.querySelector("#update-bar");
  const reloadBtn = document.querySelector("#btn-update-reload");

  // ?nosw disables offline caching and tears down any existing worker — for
  // iterative development against a live server (the cache would otherwise
  // serve a previous build).
  const noSw = new URLSearchParams(location.search).has("nosw");
  if (!("serviceWorker" in navigator) || noSw) {
    if (noSw && "serviceWorker" in navigator) {
      navigator.serviceWorker.getRegistrations().then((rs) => rs.forEach((r) => r.unregister()));
      caches?.keys?.().then((ks) => ks.forEach((k) => caches.delete(k)));
    }
    return {
      supported: false,
      checkForUpdates: async () => "unsupported",
      cacheToolchain: async () => ({ ok: false, reason: "unsupported" }),
      toolchainCached: async () => false,
    };
  }

  // Best-effort eviction protection: a fully-offline dev tool is exactly what
  // persistent storage is for. Browsers may prompt or silently grant/deny.
  navigator.storage?.persist?.().catch(() => {});

  let registration = null;
  let reloading = false;

  function offerUpdate(worker) {
    if (!bar) return;
    bar.hidden = false;
    reloadBtn?.addEventListener(
      "click",
      () => {
        reloadBtn.disabled = true;
        worker.postMessage({ type: "SKIP_WAITING" });
      },
      { once: true }
    );
  }

  function watch(reg) {
    if (reg.waiting && navigator.serviceWorker.controller) {
      offerUpdate(reg.waiting); // an update already sat waiting on load
    }
    reg.addEventListener("updatefound", () => {
      const worker = reg.installing;
      if (!worker) return;
      worker.addEventListener("statechange", () => {
        if (worker.state === "installed" && navigator.serviceWorker.controller) {
          offerUpdate(worker);
        }
      });
    });
  }

  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (reloading) return;
    reloading = true;
    location.reload();
  });

  const swUrl = new URL("sw.js", location.href);
  navigator.serviceWorker
    .register(swUrl, { scope: new URL("./", location.href).pathname })
    .then((reg) => {
      registration = reg;
      watch(reg);
      onStatus(navigator.serviceWorker.controller ? "offline-ready" : "installing");
      // Long-lived tabs (this is an editor) still hear about new deploys.
      setInterval(() => reg.update().catch(() => {}), 60 * 60 * 1000);
    })
    .catch((err) => {
      console.warn("service worker registration failed:", err);
      onStatus("failed");
    });

  return {
    supported: true,

    // -> "update-available" | "up-to-date" | "unsupported" | "error"
    async checkForUpdates() {
      if (!registration) return "error";
      try {
        await registration.update();
      } catch {
        return "error";
      }
      return registration.waiting || registration.installing
        ? "update-available"
        : "up-to-date";
    },

    // Prefetch the whole C toolchain through the service worker so native
    // builds work offline before the first build ever runs.
    async cacheToolchain(onProgress = () => {}) {
      try {
        const r = await fetch(TOOLCHAIN_MANIFEST);
        if (!r.ok) return { ok: false, reason: `HTTP ${r.status}` };
        const manifest = await r.json();
        const names = Object.keys(manifest.files || {});
        const base = TOOLCHAIN_MANIFEST.replace(/MANIFEST\.json$/, "");
        let done = 0;
        let bytes = 0;
        for (const name of names) {
          const resp = await fetch(base + name);
          if (!resp.ok) return { ok: false, reason: `${name}: HTTP ${resp.status}` };
          bytes += (await resp.arrayBuffer()).byteLength;
          done++;
          onProgress({ done, total: names.length, bytes });
        }
        return { ok: true, files: done, bytes };
      } catch (err) {
        return { ok: false, reason: String(err?.message || err) };
      }
    },

    async toolchainCached() {
      try {
        const cache = await caches.open("tlp-toolchain-v1");
        const keys = await cache.keys();
        // The compiler itself is the tell; small files ride along with it.
        return keys.some((req) => req.url.includes("clang.wasm.gz"));
      } catch {
        return false;
      }
    },
  };
}
