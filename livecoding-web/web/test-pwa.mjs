// Structural checks for the PWA pieces of a built dist/: the generated
// service worker's precache manifest must cover the build exactly, and the
// manifest/icons must be present and coherent. Run after build.sh (dist-
// dependent, like test-runtime.mjs).
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative } from "node:path";

const DIST = new URL("./dist", import.meta.url).pathname;
assert.ok(existsSync(join(DIST, "sw.js")), "dist/sw.js exists");

const sw = readFileSync(join(DIST, "sw.js"), "utf8");
assert.ok(!sw.includes("__BUILD_ID__"), "BUILD_ID injected");
assert.ok(sw.includes('const ASSET_PREFIX = ""'), "local layout has empty prefix");
const manifestMatch = sw.match(/const ASSETS = (\[[\s\S]*?\]);/);
assert.ok(manifestMatch, "precache manifest injected");
const assets = JSON.parse(manifestMatch[1]);
assert.ok(assets.length > 20, `plausible asset count (${assets.length})`);

// Every precached path exists in dist…
for (const a of assets) {
  assert.ok(existsSync(join(DIST, a)), `precached file exists: ${a}`);
  assert.ok(!a.startsWith("/") && !a.includes(".."), `scope-relative: ${a}`);
}
// …and every dist file is precached (except the root entry points, the
// worker itself, and dotfiles like the build marker).
const walk = (dir) =>
  readdirSync(dir).flatMap((name) => {
    if (name.startsWith(".")) return [];
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : [relative(DIST, p)];
  });
const skip = new Set(["index.html", "build-info.json", "sw.js"]);
const missing = walk(DIST)
  .map((p) => p.split("\\").join("/"))
  .filter((p) => !skip.has(p) && !assets.includes(p));
assert.deepEqual(missing, [], "no dist file missing from the precache");

// Key offline ingredients are actually in the list.
for (const needle of ["app.js", "sim-worker.js", "clang-worker.js", "ctx.wasm",
  "badge-tree.zip", "manifest.webmanifest", "icons/icon-192.png"]) {
  assert.ok(assets.includes(needle), `precache includes ${needle}`);
}
assert.ok(assets.some((a) => a.startsWith("pyodide/")), "pyodide precached");
assert.ok(assets.some((a) => a.startsWith("demos/")), "demos precached");

// Web app manifest: stable identity at the scope root, icons present.
const webmanifest = JSON.parse(readFileSync(join(DIST, "manifest.webmanifest"), "utf8"));
assert.equal(webmanifest.id, "../../");
assert.equal(webmanifest.start_url, "../../");
assert.equal(webmanifest.scope, "../../");
for (const icon of webmanifest.icons) {
  assert.ok(existsSync(join(DIST, icon.src)), `icon exists: ${icon.src}`);
}

// The page registers the worker and links the manifest.
const index = readFileSync(join(DIST, "index.html"), "utf8");
assert.match(index, /rel="manifest"/);
assert.match(index, /id="update-bar"/);

// The deploy-side prefix injection has exactly one anchor to rewrite.
assert.equal(sw.split('const ASSET_PREFIX = ""').length, 2, "one prefix anchor");

console.log(`PASS: PWA structure (${assets.length} files precached)`);
