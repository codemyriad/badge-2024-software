#!/usr/bin/env bash
# Build and publish the editor from the synchronized, clean fork main branch.

set -euo pipefail

fail() {
  printf 'deploy: %s\n' "$*" >&2
  exit 2
}

usage() {
  cat <<'EOF'
usage: ./deploy.sh [--dry-run] [--target NAME]

Build and test the editor, synchronize it to protogon:protogon/NAME
(default: editor), purge BunnyCDN, and verify every public object.
--dry-run stops before any remote mutation, after showing the rclone plan.
EOF
}

DRY_RUN=false
TARGET=editor
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY_RUN=true; shift ;;
    --target) [[ $# -ge 2 ]] || fail "--target requires a value"; TARGET="$2"; shift 2 ;;
    --target=*) TARGET="${1#--target=}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage >&2; fail "unknown argument: $1" ;;
  esac
done
[[ "$TARGET" =~ ^[A-Za-z0-9_-]+$ ]] || fail "invalid --target: $TARGET"

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(git -C "$HERE" rev-parse --show-toplevel)"
DIST="$HERE/dist"
RCLONE_REMOTE="${RCLONE_REMOTE:-protogon}"
DEST="${RCLONE_REMOTE}:protogon/$TARGET"
PUBLIC_URL="https://protogon.codemyriad.io/$TARGET"
PULL_ZONE_ID=6123168

for command in git npm node python3 rclone curl sha256sum; do
  command -v "$command" >/dev/null || fail "required command not found: $command"
done
if ! $DRY_RUN; then
  [[ -n "${BUNNY_API_KEY:-}" ]] || fail "BUNNY_API_KEY is required"
fi

REMOTE="$(git -C "$ROOT" config --get branch.main.remote || true)"
MERGE_REF="$(git -C "$ROOT" config --get branch.main.merge || true)"
[[ -n "$REMOTE" ]] || fail "main has no configured remote"
[[ "$MERGE_REF" == refs/heads/main ]] || fail "main must track a remote main branch"

REMOTE_URL="$(git -C "$ROOT" remote get-url "$REMOTE")"
case "$REMOTE_URL" in
  https://github.com/codemyriad/badge-2024-software|\
  https://github.com/codemyriad/badge-2024-software.git|\
  git@github.com:codemyriad/badge-2024-software|\
  git@github.com:codemyriad/badge-2024-software.git|\
  ssh://git@github.com/codemyriad/badge-2024-software|\
  ssh://git@github.com/codemyriad/badge-2024-software.git) ;;
  *) fail "main remote is not the Code Myriad fork: $REMOTE_URL" ;;
esac

SOURCE_HEAD=""
assert_clean_synced_main() {
  local branch status remote_head
  branch="$(git -C "$ROOT" branch --show-current)"
  [[ "$branch" == main ]] || fail "deployment must run from main (currently $branch)"
  status="$(git -C "$ROOT" status --porcelain --untracked-files=normal)"
  [[ -z "$status" ]] || {
    printf '%s\n' "$status" >&2
    fail "working tree is not clean"
  }
  git -C "$ROOT" fetch --no-tags "$REMOTE" refs/heads/main
  SOURCE_HEAD="$(git -C "$ROOT" rev-parse HEAD)"
  remote_head="$(git -C "$ROOT" rev-parse FETCH_HEAD)"
  [[ "$SOURCE_HEAD" == "$remote_head" ]] ||
    fail "local main is not exactly synchronized with $REMOTE/main"
}

assert_clean_synced_main

cd "$HERE"
./build.sh
npm test
npm run test:runtime
python3 -m unittest discover -t "$ROOT" -s "$ROOT/tests" -v

# A build can take long enough for main to move. Refuse to deploy a stale tip.
assert_clean_synced_main

BUILD_ID="$(python3 - "$DIST/build-info.json" "$SOURCE_HEAD" <<'PY'
import json, re, sys

path, expected = sys.argv[1:]
with open(path) as f:
    info = json.load(f)
if info.get("source_commit") != expected:
    raise SystemExit("build-info source commit does not match HEAD")
if info.get("source_ref") != "main":
    raise SystemExit("build-info source ref is not main")
if info.get("source_dirty") is not False:
    raise SystemExit("build-info says the source was dirty")
build_id = info.get("build_id")
if not isinstance(build_id, str) or not re.fullmatch(r"[A-Za-z0-9._-]+", build_id):
    raise SystemExit("build-info has an invalid build ID")
if not build_id.startswith(expected[:12] + "-"):
    raise SystemExit("build-info build ID does not belong to HEAD")
print(build_id)
PY
)"

ASSET_DEST="$DEST/builds/$BUILD_ID"
ASSET_URL="$PUBLIC_URL/builds/$BUILD_ID"
PROMOTE_INDEX="$(mktemp "${TMPDIR:-/tmp}/protogon-index.XXXXXX")"
trap 'rm -f -- "$PROMOTE_INDEX"' EXIT
python3 - "$DIST/index.html" "$PROMOTE_INDEX" "$BUILD_ID" <<'PY'
import sys

source, destination, build_id = sys.argv[1:]
with open(source) as f:
    document = f.read()
needle = "<head>"
if document.count(needle) != 1:
    raise SystemExit("index does not contain exactly one <head> element")
document = document.replace(
    needle,
    f'{needle}\n<base href="./builds/{build_id}/">',
    1,
)
with open(destination, "w") as f:
    f.write(document)
PY

assert_safe_browser_cache() {
  local url="$1" headers status cache_control
  headers="$(curl -sS --retry 3 --retry-all-errors -D - -o /dev/null "$url" 2>/dev/null || true)"
  status="$(printf '%s\n' "$headers" | awk 'NR==1{print $2; exit}')"
  if [[ -z "$status" || "$status" == 404 ]]; then
    # Nothing deployed at this target yet (e.g. a brand-new --target); there is
    # no stale cached response to worry about.
    return 0
  fi
  cache_control="$(printf '%s\n' "$headers" |
    awk 'BEGIN { IGNORECASE=1 } /^cache-control:/ { sub(/^[^:]*:[[:space:]]*/, ""); sub(/\r$/, ""); print; exit }')"
  case "$cache_control" in
    *max-age=0*|*no-cache*|*no-store*) ;;
    *) fail "unsafe browser cache policy for $url: ${cache_control:-missing}" ;;
  esac
}

if ! $DRY_RUN; then
  # build-info.json does not exist before the first guarded deployment to a
  # target, but if the two entry points already exist there they must already
  # be safe for returning browsers.
  assert_safe_browser_cache "$PUBLIC_URL/"
  assert_safe_browser_cache "$PUBLIC_URL/index.html"
fi

SYNC_FLAGS=(
  --checksum
  --delete-after
  --exclude /index.html
  --exclude /build-info.json
  --combined -
)
COPY_FLAGS=(--checksum -v)
if $DRY_RUN; then
  SYNC_FLAGS+=(--dry-run)
  COPY_FLAGS+=(--dry-run)
fi

# Upload into a new immutable namespace. An interrupted transfer cannot alter
# assets used by either the old index or any earlier cached index.
rclone sync "$DIST/" "$ASSET_DEST/" "${SYNC_FLAGS[@]}"
if ! $DRY_RUN; then
  rclone check "$DIST/" "$ASSET_DEST/" --download \
    --exclude /index.html --exclude /build-info.json --combined -
fi
rclone copyto "$DIST/build-info.json" "$DEST/build-info.json" "${COPY_FLAGS[@]}"
# Promote the only user-facing entry point after every referenced asset exists.
rclone copyto "$PROMOTE_INDEX" "$DEST/index.html" "${COPY_FLAGS[@]}"

if $DRY_RUN; then
  echo "deploy: dry run complete; nothing was uploaded or purged"
  exit 0
fi

purge_status="$(curl -sS --retry 3 --retry-all-errors -o /dev/null -w '%{http_code}' \
  -X POST -H "AccessKey: $BUNNY_API_KEY" \
  "https://api.bunny.net/pullzone/$PULL_ZONE_ID/purgeCache")"
[[ "$purge_status" == 204 ]] || fail "Bunny purge returned HTTP $purge_status"

file_sha() {
  sha256sum "$1" | awk '{print $1}'
}

url_sha() {
  curl -fsS --retry 5 --retry-all-errors -H 'Cache-Control: no-cache' "$1" |
    sha256sum | awk '{print $1}'
}

expected_info="$(file_sha "$DIST/build-info.json")"
expected_index="$(file_sha "$PROMOTE_INDEX")"
cdn_ready=false
for attempt in {1..12}; do
  actual_info="$(url_sha "$PUBLIC_URL/build-info.json" 2>/dev/null || true)"
  actual_index="$(url_sha "$PUBLIC_URL/index.html" 2>/dev/null || true)"
  actual_root="$(url_sha "$PUBLIC_URL/" 2>/dev/null || true)"
  if [[ "$actual_info" == "$expected_info" &&
        "$actual_index" == "$expected_index" &&
        "$actual_root" == "$expected_index" ]]; then
    cdn_ready=true
    break
  fi
  echo "deploy: waiting for CDN purge ($attempt/12)"
  sleep 5
done
$cdn_ready || fail "CDN did not expose the new build in time"

assert_safe_browser_cache "$PUBLIC_URL/"
assert_safe_browser_cache "$PUBLIC_URL/index.html"
assert_safe_browser_cache "$PUBLIC_URL/build-info.json"

failed=0
while IFS= read -r -d '' file; do
  rel="${file#"$DIST/"}"
  [[ "$rel" == index.html || "$rel" == build-info.json ]] && continue
  [[ "$rel" == .* || "$rel" == */.* ]] && continue
  local_hash="$(file_sha "$file")"
  cdn_hash="$(url_sha "$ASSET_URL/$rel" 2>/dev/null || true)"
  if [[ "$local_hash" != "$cdn_hash" ]]; then
    printf 'deploy: CDN mismatch: %s\n' "$rel" >&2
    failed=1
  fi
done < <(find "$DIST" -type f -print0)
[[ "$failed" == 0 ]] || fail "one or more CDN objects failed verification"

echo "deploy: published and verified $SOURCE_HEAD as $BUILD_ID"
