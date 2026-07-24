#!/usr/bin/env bash
# Build the Tildagon live playground into ./dist — a fully static site.
#
# Downloads (cached in .cache/, all version-pinned):
#   - pyodide 314.0.2           the 5 files needed to self-host CPython-in-wasm
#   - badge-2024-software       official firmware + sim @ BADGE_SHA (MIT)
# Everything is served same-origin; the built site has zero runtime
# dependencies on any CDN.
#
# Usage:  ./build.sh          (needs: bash, curl, tar, python3, node/npm >= 20,
#                              sha256sum)

set -euo pipefail

PYODIDE_VERSION=314.0.2
BADGE_SHA=66ebec007c625a486adfd2855f3563b5c9d8a726
# mpy-cross compiled to wasm (MIT, pybricks) — emits pure-bytecode .mpy v6.0,
# loadable by any v6 firmware incl. the Tildagon pin (MicroPython 1.28.0).
MPYCROSS_VERSION=2.0.0
MPYCROSS_SHA256=a861d4fe8dff977536575c39c9ec7072e7e9bdd39846e113148920a10117181d

HERE="$(cd "$(dirname "$0")" && pwd)"
DEMOS_DIR="$(dirname "$HERE")"
CACHE="$HERE/.cache"
DIST="${OUT_DIR:-$HERE/dist}"

# Build provenance is public in build-info.json. Keep BUILD_ID unique even for
# repeated builds of the same commit: browsers use it in asset URLs, while the
# source commit remains independently verifiable.
SOURCE_COMMIT=unknown
SOURCE_REF=unknown
SOURCE_DIRTY=true
if git -C "$HERE" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  SOURCE_COMMIT="$(git -C "$HERE" rev-parse HEAD)"
  SOURCE_REF="$(git -C "$HERE" symbolic-ref -q --short HEAD || printf detached)"
  if [[ -z "$(git -C "$HERE" status --porcelain --untracked-files=normal)" ]]; then
    SOURCE_DIRTY=false
  fi
fi
BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
BUILD_ID="${SOURCE_COMMIT:0:12}-$(python3 -c 'import time; print(time.time_ns())')"
[[ "$BUILD_ID" =~ ^[A-Za-z0-9._-]+$ ]] || {
  echo "invalid BUILD_ID: $BUILD_ID" >&2
  exit 2
}
# Later build stages cd to HERE. Resolve custom relative paths now so every
# stage writes to the same directory and the ownership guard sees its real path.
DIST="$(python3 -c 'import os, sys; print(os.path.abspath(sys.argv[1]))' "$DIST")"

mkdir -p "$CACHE"
if [[ -z "$DIST" || "$DIST" == "/" || "$DIST" == "$HERE" || "$DIST" == "$CACHE" ]]; then
  echo "refusing unsafe output directory: $DIST" >&2
  exit 2
fi
# dist is a build artifact, not an incremental cache. Recreate it so files
# removed or renamed in src cannot survive into a later deployment. The default
# path is owned by this build. A custom existing directory must carry our marker
# before we recursively replace it, so an OUT_DIR typo cannot erase user data.
BUILD_MARKER="$DIST/.tildagon-playground-build"
BUILD_MARKER_MAGIC=tildagon-live-playground-dist-v1
if [[ -e "$DIST" && "$DIST" != "$HERE/dist" ]]; then
  if [[ ! -f "$BUILD_MARKER" ]]; then
    echo "refusing to replace unowned OUT_DIR (marker missing): $DIST" >&2
    exit 2
  fi
  if [[ "$(<"$BUILD_MARKER")" != "$BUILD_MARKER_MAGIC" ]]; then
    echo "refusing to replace unowned OUT_DIR (marker invalid): $DIST" >&2
    exit 2
  fi
fi
rm -rf -- "$DIST"
mkdir -p "$DIST"
printf '%s\n' "$BUILD_MARKER_MAGIC" > "$BUILD_MARKER"

# --- 1. pyodide --------------------------------------------------------------
PYO_TGZ="$CACHE/pyodide-$PYODIDE_VERSION.tgz"
if [ ! -f "$PYO_TGZ" ]; then
  echo ">> fetching pyodide $PYODIDE_VERSION"
  curl -fsSL "https://registry.npmjs.org/pyodide/-/pyodide-$PYODIDE_VERSION.tgz" -o "$PYO_TGZ.tmp"
  mv "$PYO_TGZ.tmp" "$PYO_TGZ"
fi
mkdir -p "$DIST/pyodide"
tar -xzf "$PYO_TGZ" -C "$DIST/pyodide" --strip-components=1 \
  package/pyodide.mjs package/pyodide.asm.mjs package/pyodide.asm.wasm \
  package/python_stdlib.zip package/pyodide-lock.json
# Ship the ES modules as .js: browsers enforce a JavaScript MIME type on
# module imports and some static hosts serve .mjs as text/plain.
mv "$DIST/pyodide/pyodide.mjs" "$DIST/pyodide/pyodide.js"
mv "$DIST/pyodide/pyodide.asm.mjs" "$DIST/pyodide/pyodide.asm.js"
sed -i.bak 's/pyodide\.asm\.mjs/pyodide.asm.js/g' \
  "$DIST/pyodide/pyodide.js" "$DIST/pyodide/pyodide.asm.js"
rm -f "$DIST/pyodide/"*.bak

# --- 2. badge firmware + sim fakes -------------------------------------------
BADGE_TGZ="$CACHE/badge-$BADGE_SHA.tar.gz"
if [ ! -f "$BADGE_TGZ" ]; then
  echo ">> fetching badge-2024-software @ ${BADGE_SHA:0:9}"
  curl -fsSL "https://codeload.github.com/emfcamp/badge-2024-software/tar.gz/$BADGE_SHA" -o "$BADGE_TGZ.tmp"
  mv "$BADGE_TGZ.tmp" "$BADGE_TGZ"
fi

BADGE_SRC="$CACHE/badge-src"
rm -rf "$BADGE_SRC"
mkdir -p "$BADGE_SRC"
tar -xzf "$BADGE_TGZ" -C "$BADGE_SRC" --strip-components=1 \
  "badge-2024-software-$BADGE_SHA/modules" \
  "badge-2024-software-$BADGE_SHA/sim/fakes" \
  "badge-2024-software-$BADGE_SHA/sim/wasm/ctx.wasm" \
  "badge-2024-software-$BADGE_SHA/sim/background.png" \
  "badge-2024-software-$BADGE_SHA/LICENSE"

echo ">> assembling badge tree"
TREE="$CACHE/tree"
rm -rf "$TREE"
mkdir -p "$TREE"
cp -r "$BADGE_SRC/modules" "$TREE/modules"
cp -r "$BADGE_SRC/sim/fakes" "$TREE/fakes"
# Browser replacements (see overlay/*.py) + fakes that can't work here:
rm -f "$TREE/fakes/_sim.py" "$TREE/fakes/ctx.py" "$TREE/fakes/time.py" \
      "$TREE/fakes/urequests.py"
cp "$HERE/overlay/"*.py "$TREE/fakes/"

python3 - "$TREE" "$DIST/badge-tree.zip" <<'EOF'
import os, sys, zipfile
tree, out = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    for root, dirs, files in os.walk(tree):
        dirs[:] = [d for d in dirs if d != "__pycache__"]
        for f in files:
            p = os.path.join(root, f)
            z.write(p, os.path.relpath(p, tree))
print(f"   badge-tree.zip: {os.path.getsize(out)//1024} KiB")
EOF

cp "$BADGE_SRC/sim/wasm/ctx.wasm" "$DIST/ctx.wasm"
cp "$BADGE_SRC/sim/background.png" "$DIST/badge.png"
cp "$BADGE_SRC/LICENSE" "$DIST/LICENSE-badge-2024-software.txt"
cp "$HERE/boot.py" "$DIST/boot.py"

# --- 2b. fonts (IBM Plex, vendored so the site stays zero-CDN) ----------------
# Latin subsets from Google Fonts; gstatic files are content-addressed, so the
# URLs are stable and the checksums pin them. Sans is the variable font (one
# file covers weights 100-700); Mono needs one file per weight.
echo ">> fonts (IBM Plex)"
mkdir -p "$DIST/fonts"
while read -r name url sha; do
  [ -z "$name" ] && continue
  f="$CACHE/$name"
  if [ ! -f "$f" ]; then
    curl -fsSL "$url" -o "$f.tmp"
    echo "$sha  $f.tmp" | sha256sum -c - >/dev/null
    mv "$f.tmp" "$f"
  fi
  cp "$f" "$DIST/fonts/$name"
done <<'FONTS'
plex-sans-var.woff2 https://fonts.gstatic.com/s/ibmplexsans/v23/zYXzKVElMYYaJe8bpLHnCwDKr932-G7dytD-Dmu1syxeKYY.woff2 e2291e842cf5af167122a22881a740c7f2dda7716f1e8cd76680264f4a859470
plex-mono-400.woff2 https://fonts.gstatic.com/s/ibmplexmono/v20/-F63fjptAgt5VM-kVkqdyU8n1i8q1w.woff2 08949f728dc52d528e69b1667d15c89a5686a4ee9a296ff90983985f99c380f7
plex-mono-500.woff2 https://fonts.gstatic.com/s/ibmplexmono/v20/-F6qfjptAgt5VM-kVkqdyU8n3twJwlBFgg.woff2 01d285447409c8a588692162439a038b8cbd7871309ee20267b0d2d91c6e8e22
plex-mono-600.woff2 https://fonts.gstatic.com/s/ibmplexmono/v20/-F6qfjptAgt5VM-kVkqdyU8n3vAOwlBFgg.woff2 0d1f0b8d0722224e32e9f28261bdc86c79115be73444ae5eceb73976a1bcdf83
FONTS

# --- 3. demo sources + manifest -----------------------------------------------
echo ">> collecting demos"
rm -rf "$DIST/demos"   # else renamed/removed demos linger from an earlier build
mkdir -p "$DIST/demos"
python3 - "$DEMOS_DIR" "$DIST/demos" <<'EOF'
import json, os, re, shutil, sys
demos_dir, out = sys.argv[1], sys.argv[2]
entries = []
missing_previews = []
for name in os.listdir(demos_dir):
    app = os.path.join(demos_dir, name, "app.py")
    if not os.path.isfile(app):
        continue
    # Join the wrapped opening comment so the gallery gets the complete blurb,
    # not just whichever words happened to fit on the first physical line.
    head = []
    for line in open(app).read().splitlines():
        if line.strip() == "#":
            break
        if not line.lstrip().startswith("#"):
            break
        head.append(line.lstrip("# ").rstrip())
    first = " ".join(head)
    m = re.match(rf"{re.escape(name)}\s*\((\d+)\)\s*--\s*(.+)", first)
    if m:
        n = int(m.group(1))
        rest = m.group(2)
        title = rest.split(".")[0].strip()
        blurb = rest.strip()
    else:
        n, title, blurb = 999, name, ""
    shutil.copy(app, os.path.join(out, f"{name}.py"))
    # Multi-file demos (C native modules + their fallbacks): ship a bundle
    # JSON next to the plain app.py. The serialization mirrors web/src/files.js
    # makeBundle() BYTE-FOR-BYTE (app.py first, rest sorted, compact JSON) —
    # the editor compares bundle strings for dirty tracking, so a shipped
    # bundle that re-serializes differently would open as instantly edited.
    demo_dir = os.path.join(demos_dir, name)
    extra = {}
    for fn in sorted(os.listdir(demo_dir)):
        if fn.endswith(".py") and fn != "app.py":
            extra[fn] = open(os.path.join(demo_dir, fn)).read()
    native_dir = os.path.join(demo_dir, "native")
    if os.path.isdir(native_dir):
        for fn in sorted(os.listdir(native_dir)):
            if fn.endswith((".c", ".h")):
                extra[f"native/{fn}"] = open(os.path.join(native_dir, fn)).read()
    is_bundle = bool(extra)
    if is_bundle:
        ordered = {"app.py": open(app).read()}
        for key in sorted(extra):
            ordered[key] = extra[key]
        bundle = json.dumps(
            {"__tlp_files__": 1, "files": ordered},
            separators=(",", ":"), ensure_ascii=False,
        )
        with open(os.path.join(out, f"{name}.json"), "w") as f:
            f.write(bundle)
    # Bundled gallery thumbnail: an emulator-captured frame, committed next
    # to the demo (regenerate via renderPreviewPack — see web/README.md).
    preview = os.path.join(demos_dir, name, "preview.png")
    if os.path.isfile(preview):
        shutil.copy(preview, os.path.join(out, f"{name}.png"))
    else:
        missing_previews.append(name)
    entry = {"id": name, "n": n, "title": title, "blurb": blurb}
    if is_bundle:
        entry["files"] = True
    entries.append(entry)
entries.sort(key=lambda e: e["n"])
with open(os.path.join(out, "demos.json"), "w") as f:
    json.dump(entries, f, indent=1)
print(f"   {len(entries)} demos: " + ", ".join(e["id"] for e in entries))
if missing_previews:
    print("   WARNING: no preview.png (gallery shows a skeleton tile): "
          + ", ".join(sorted(missing_previews)))
EOF

# --- 3b. the one-file version: all code + mission, as markdown -----------------
echo ">> composing code.md"
python3 - "$DEMOS_DIR" "$HERE/src/code-intro.md" "$DIST/code.md" <<'EOF'
import json, os, re, sys
demos_dir, intro_path, out = sys.argv[1], sys.argv[2], sys.argv[3]

entries = []
for name in os.listdir(demos_dir):
    app = os.path.join(demos_dir, name, "app.py")
    if not os.path.isfile(app):
        continue
    src = open(app).read()
    # the opening comment wraps: join lines until the bare "#" separator
    head = []
    for line in src.split("\n"):
        if line.strip() == "#":
            break
        head.append(line.lstrip("# ").rstrip())
    first = " ".join(head)
    m = re.match(rf"{re.escape(name)}\s*\((\d+)\)\s*--\s*(.+)", first)
    if not m:
        continue
    n, rest = int(m.group(1)), m.group(2)
    title = rest.split(".")[0].strip()
    blurb = ".".join(rest.split(".")[1:]).strip().rstrip(".")
    prior = re.search(r"(?:See also:|Credits:).*?(https?://\S+)", src, re.S)
    entries.append({"n": n, "id": name, "title": title, "blurb": blurb,
                    "prior": prior.group(1) if prior else None, "src": src})
entries.sort(key=lambda e: e["n"])

parts = [open(intro_path).read().rstrip(), "", "## The programs", ""]
for e in entries:
    line = f"{e['n']}. **[{e['title']}](#{e['n']}--{e['id']})** — {e['blurb'] or e['id']}"
    parts.append(line)
parts.append("")

for e in entries:
    parts.append("---")
    parts.append("")
    parts.append(f"## {e['n']} · {e['id']}")
    parts.append("")
    links = [f"[play with it live](https://protogon.codemyriad.io/editor/#{e['id']})"]
    if e["prior"]:
        links.append(f"[see also]({e['prior']})")
    parts.append(f"**{e['title']}** · " + " · ".join(links))
    parts.append("")
    parts.append("```python")
    parts.append(e["src"].rstrip())
    parts.append("```")
    parts.append("")

open(out, "w").write("\n".join(parts) + "\n")
print(f"   code.md: {os.path.getsize(out)//1024} KiB, {len(entries)} programs")
EOF

# --- 3c. hardware bring-up notes ------------------------------------------------
cp "$HERE/hardware-notes.md" "$DIST/hardware-notes.md"
cp "$HERE/c-modules.md" "$DIST/c-modules.md"

# --- 3c. prebuilt native artifacts (demo C modules) --------------------------------
# Demos with native/ C modules ship their compiled .mpy as content-addressed
# natmods/<key>.json so the deployed (static, serverless) site can flash them
# with zero compile infrastructure. Building needs docker + the pinned IDF
# image; when absent we fall back to whatever native-build/out/ already holds.
echo ">> prebuilt native artifacts"
mkdir -p "$DIST/natmods"
NATIVE_BUILD_DIR="$HERE/../native-build"
if docker info >/dev/null 2>&1; then
  python3 "$NATIVE_BUILD_DIR/prebuild_demos.py" \
    || { echo "   ERROR: demo native build failed"; exit 1; }
else
  echo "   docker unavailable: shipping existing native-build/out/ artifacts as-is"
fi
if compgen -G "$NATIVE_BUILD_DIR/out/*.json" >/dev/null; then
  cp "$NATIVE_BUILD_DIR/out/"*.json "$DIST/natmods/"
  echo "   $(ls "$DIST/natmods" | wc -l) artifact(s)"
else
  # A bundle demo without its artifact means the deployed site can't flash it.
  if grep -q '"files": true' "$DIST/demos/demos.json" 2>/dev/null ||
     grep -q '"files":true' "$DIST/demos/demos.json" 2>/dev/null; then
    echo "   WARNING: bundle demos exist but no prebuilt artifacts were found"
  fi
fi

# --- 3d. prebuilt PREVIEW modules (demo C modules → wasm side modules) --------------
# So opening a C demo runs its real C instantly, with no ~15 MB in-browser
# toolchain download. Runs the exact browser preview pipeline (clang.wasm +
# wasm-ld.wasm from the mpy-preview-v1 bundle) under Node, keyed identically to
# the client (previews/<key>.json). Network-tolerant: warns + skips if the
# toolchain can't be fetched (the demo then compiles in-browser at runtime).
echo ">> prebuilt preview modules"
mkdir -p "$DIST/previews"
node "$NATIVE_BUILD_DIR/browser-preview/prebuild_previews.mjs" "$DEMOS_DIR" "$DIST" \
  || { echo "   ERROR: preview prebuild failed"; exit 1; }

# --- 4. bundle the JS -----------------------------------------------------------
echo ">> bundling editor + app (esbuild)"
cd "$HERE"
# npm ci installs the exact tree from the committed package-lock.json and
# verifies every package against its integrity hash (fails loudly on drift),
# rather than silently accepting a stale node_modules tree.
npm ci --no-audit --no-fund
node_modules/.bin/esbuild src/app.js --bundle --format=esm --minify --target=es2020 \
  --define:__BUILD_ID__="\"$BUILD_ID\"" --outfile="$DIST/app.js"
node_modules/.bin/esbuild src/sim-worker.js --bundle --format=esm --minify --target=es2020 \
  --define:__BUILD_ID__="\"$BUILD_ID\"" --outfile="$DIST/sim-worker.js"
node_modules/.bin/esbuild src/clang-worker.js --bundle --format=esm --minify --target=es2020 \
  --define:__BUILD_ID__="\"$BUILD_ID\"" --outfile="$DIST/clang-worker.js"
node_modules/.bin/esbuild src/preview-worker.js --bundle --format=esm --minify --target=es2020 \
  --define:__BUILD_ID__="\"$BUILD_ID\"" --outfile="$DIST/preview-worker.js"

# --- 4b. mpy-cross (wasm) --------------------------------------------------------
# The npm package ships a CommonJS wrapper + Emscripten UMD glue; esbuild
# re-wraps them as one browser ES module. The wasm is fetched at runtime via
# the URL flash.js passes as compile()'s 4th argument.
MPY_TGZ="$CACHE/mpy-cross-v6-$MPYCROSS_VERSION.tgz"
if [ ! -f "$MPY_TGZ" ]; then
  echo ">> fetching @pybricks/mpy-cross-v6 $MPYCROSS_VERSION"
  curl -fsSL "https://registry.npmjs.org/@pybricks/mpy-cross-v6/-/mpy-cross-v6-$MPYCROSS_VERSION.tgz" -o "$MPY_TGZ.tmp"
  echo "$MPYCROSS_SHA256  $MPY_TGZ.tmp" | sha256sum -c - >/dev/null
  mv "$MPY_TGZ.tmp" "$MPY_TGZ"
fi
MPY_SRC="$CACHE/mpy-cross-src"
rm -rf "$MPY_SRC"
mkdir -p "$MPY_SRC"
tar -xzf "$MPY_TGZ" -C "$MPY_SRC" --strip-components=1 \
  package/package.json package/build/index.js package/build/mpy-cross-v6.js \
  package/build/mpy-cross-v6.wasm package/LICENSE
mkdir -p "$DIST/mpy-cross"
node_modules/.bin/esbuild "$MPY_SRC/build/index.js" --bundle --format=esm --minify \
  --platform=browser --target=es2020 --external:fs --external:path \
  --outfile="$DIST/mpy-cross/index.js"
cp "$MPY_SRC/build/mpy-cross-v6.wasm" "$DIST/mpy-cross/mpy-cross-v6.wasm"
cp "$MPY_SRC/LICENSE" "$DIST/mpy-cross/LICENSE.txt"

cp "$HERE/src/style.css" "$DIST/"
# PWA shell: manifest + icons. Their relative start_url/scope ("../../")
# resolve to the deploy target root from builds/<id>/manifest.json;
# local flat dist isn't installable (dev only), which is fine.
cp "$HERE/src/manifest.json" "$DIST/"
mkdir -p "$DIST/icons"
cp "$HERE/src/icons/"*.png "$DIST/icons/"
# Version the page's own entry points too, for caches that ignore no-store
# (and CDNs with long s-maxage — some hosts cache for a week).
sed -e "s/src=\"app.js\"/src=\"app.js?b=$BUILD_ID\"/" \
    -e "s/href=\"style.css\"/href=\"style.css?b=$BUILD_ID\"/" \
    "$HERE/src/index.html" > "$DIST/index.html"

python3 - "$DIST/build-info.json" "$BUILD_ID" "$SOURCE_COMMIT" "$SOURCE_REF" \
  "$SOURCE_DIRTY" "$BUILT_AT" "$BADGE_SHA" "$PYODIDE_VERSION" \
  "$MPYCROSS_VERSION" <<'EOF'
import json, sys

(out, build_id, source_commit, source_ref, source_dirty, built_at,
 badge_commit, pyodide_version, mpycross_version) = sys.argv[1:]
with open(out, "w") as f:
    json.dump({
        "schema": 1,
        "build_id": build_id,
        "source_commit": source_commit,
        "source_ref": source_ref,
        "source_dirty": source_dirty == "true",
        "built_at": built_at,
        "badge_commit": badge_commit,
        "pyodide_version": pyodide_version,
        "mpycross_version": mpycross_version,
    }, f, indent=2)
    f.write("\n")
EOF

# --- 6. service worker (offline PWA) --------------------------------------------
# Generated LAST so the precache manifest covers every file above. Local dist
# is flat, so ASSET_PREFIX is empty; the deploy script re-injects
# "builds/<BUILD_ID>/" when promoting sw.js to the target root (the sw source
# keeps the list scope-relative either way).
echo ">> service worker (offline precache manifest)"
python3 - "$HERE/src/sw.js" "$DIST" "$BUILD_ID" <<'EOF'
import json, os, sys

src, dist, build_id = sys.argv[1:]
assets = []
for root, dirs, files in os.walk(dist):
    dirs[:] = [d for d in dirs if not d.startswith(".")]
    for name in files:
        if name.startswith("."):
            continue
        rel = os.path.relpath(os.path.join(root, name), dist)
        # Root entry points are cached separately (they change per deploy at
        # a fixed URL); sw.js must never cache itself.
        if rel in ("index.html", "build-info.json", "sw.js"):
            continue
        assets.append(rel.replace(os.sep, "/"))
assets.sort()
sw = open(src).read()
sw = sw.replace("__BUILD_ID__", build_id)
sw = sw.replace('"__ASSET_PREFIX__"', json.dumps(""))
sw = sw.replace("__PRECACHE_MANIFEST__", json.dumps(assets, indent=0))
with open(os.path.join(dist, "sw.js"), "w") as f:
    f.write(sw)
total = sum(
    os.path.getsize(os.path.join(dist, a)) for a in assets
)
print(f"   {len(assets)} files precached ({total // (1024*1024)} MiB)")
EOF

echo ">> done: $DIST"
du -sh "$DIST" | sed 's/^/   /'
echo "   serve with: python3 $(basename "$HERE")/serve.py  (or any static host)"
