#!/usr/bin/env python3
"""Dev server for the playground: static files from ./dist with the right
mime types, no caching, and cross-origin isolation headers (COOP/COEP).

The playground itself does not need SharedArrayBuffer, but serving
cross-origin-isolated keeps it ready for pyodide.setInterruptBuffer (instant
Ctrl-C into runaway Python instead of a worker reboot) and mirrors what the
production host (BunnyCDN) is configured to send.

Also exposes the native-module compile service (see ../native-build/):
POST /native-build/compile and GET /native-build/status.

GET /toolchains/... serves the browser compiler bundle (clang.wasm etc.,
see ../native-build/browser/README.md) from a local disk cache
(.cache/toolchains/), fetching each file from the production host on first
miss and keeping it forever — same-origin for COEP without bundling ~15 MB
into dist/.

Usage: python3 serve.py [port]   (default 8343)
"""
import http.server
import json
import os
import re
import sys
import threading
import time
import urllib.error
import urllib.request

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8343
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "dist")

# --- /toolchains/ proxy cache -------------------------------------------------
TOOLCHAIN_UPSTREAM = "https://protogon.codemyriad.io"
TOOLCHAIN_CACHE = os.path.join(
    os.path.dirname(os.path.abspath(__file__)), ".cache", "toolchains")
TOOLCHAIN_PATH_RE = re.compile(r"/toolchains/[A-Za-z0-9._/-]+\Z")
TOOLCHAIN_FETCH_TIMEOUT = 60  # seconds
# suffix -> content-type, longest match wins (.tar.gz before a plain lookup)
TOOLCHAIN_TYPES = (
    (".mjs", "text/javascript"),
    (".json", "application/json"),
    (".gz", "application/gzip"),  # covers .wasm.gz and .tar.gz
    (".whl", "application/octet-stream"),
    (".wasm", "application/wasm"),
)

sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.abspath(__file__)), os.pardir, "native-build"))
import build_natmod

MAX_COMPILE_BODY = 2 * 1024 * 1024  # request cap for /native-build/compile

# Docker availability is probed lazily and cached for a minute.
_docker_probe = {"at": None, "ok": False}
_docker_probe_lock = threading.Lock()


def docker_available():
    with _docker_probe_lock:
        now = time.monotonic()
        if _docker_probe["at"] is None or now - _docker_probe["at"] > 60:
            _docker_probe["ok"] = build_natmod.docker_available()
            _docker_probe["at"] = now
        return _docker_probe["ok"]


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript",
        ".mjs": "text/javascript",
        ".wasm": "application/wasm",
        ".json": "application/json",
        ".zip": "application/zip",
        ".py": "text/x-python",
        ".webmanifest": "application/manifest+json",
    }

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=ROOT, **kwargs)

    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def log_message(self, fmt, *args):
        pass  # quiet

    # --- native-module compile service (everything else is static files) ---

    def send_json(self, obj, status=200):
        body = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()  # adds the COOP/COEP + no-store headers above
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/native-build/status":
            self.send_json({
                "available": True,
                "toolchain": build_natmod.toolchain_info(),
                "docker": docker_available(),
            })
            return
        if self.path.startswith("/toolchains/"):
            self.serve_toolchain(head_only=False)
            return
        super().do_GET()

    def do_HEAD(self):
        if self.path.startswith("/toolchains/"):
            self.serve_toolchain(head_only=True)
            return
        super().do_HEAD()

    # --- /toolchains/ proxy cache (immutable versioned bundles) ---------------

    def toolchain_cache_path(self):
        """Validated on-disk cache path for self.path, or None if unsafe.

        Only [A-Za-z0-9._/-] after /toolchains/, no '..' or '.' segments,
        and the result must resolve under TOOLCHAIN_CACHE.
        """
        path = self.path.split("?", 1)[0].split("#", 1)[0]
        if not TOOLCHAIN_PATH_RE.fullmatch(path):
            return None
        rel = path[len("/toolchains/"):]
        parts = rel.split("/")
        if any(p in ("", ".", "..") for p in parts):
            return None
        local = os.path.realpath(os.path.join(TOOLCHAIN_CACHE, *parts))
        if not local.startswith(os.path.realpath(TOOLCHAIN_CACHE) + os.sep):
            return None
        return local

    def serve_toolchain(self, head_only):
        local = self.toolchain_cache_path()
        if local is None:
            self.send_error(400, "Bad toolchain path")
            return
        if not os.path.isfile(local):
            url = TOOLCHAIN_UPSTREAM + self.path.split("?", 1)[0]
            print(f"toolchains: miss, fetching {url}", flush=True)
            try:
                req = urllib.request.Request(
                    url, headers={"Cache-Control": "no-cache"})
                with urllib.request.urlopen(
                        req, timeout=TOOLCHAIN_FETCH_TIMEOUT) as resp:
                    body = resp.read()
            except urllib.error.HTTPError as exc:
                self.send_error(exc.code, f"Upstream: {exc.reason}")
                return
            except OSError as exc:
                self.send_error(502, f"Upstream fetch failed: {exc}")
                return
            os.makedirs(os.path.dirname(local), exist_ok=True)
            tmp = local + f".tmp.{os.getpid()}"
            with open(tmp, "wb") as f:
                f.write(body)
            os.replace(tmp, local)  # atomic: no partial files on crash
            print(f"toolchains: cached {self.path} ({len(body)} bytes)",
                  flush=True)
        else:
            print(f"toolchains: cache hit {self.path}", flush=True)
        ctype = "application/octet-stream"
        for suffix, t in TOOLCHAIN_TYPES:
            if local.endswith(suffix):
                ctype = t
                break
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(os.path.getsize(local)))
        self.end_headers()  # adds the COOP/COEP + no-store headers above
        if head_only:
            return
        with open(local, "rb") as f:
            while True:
                chunk = f.read(1024 * 1024)
                if not chunk:
                    break
                self.wfile.write(chunk)

    def do_POST(self):
        if self.path != "/native-build/compile":
            # what SimpleHTTPRequestHandler (no do_POST) answered before
            self.send_error(501, "Unsupported method ('POST')")
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if length < 0 or length > MAX_COMPILE_BODY:
            self.close_connection = True
            self.send_json({
                "success": False,
                "artifacts": {},
                "diagnostics": [build_natmod.make_diag(
                    f"request body too large (limit {MAX_COMPILE_BODY} bytes)")],
                "rawOutput": "",
                "toolchain": build_natmod.toolchain_info(),
            }, status=413)
            return
        body = self.rfile.read(length)
        try:
            request = json.loads(body)
        except ValueError as exc:
            response = build_natmod.error_response(
                [f"malformed request JSON: {exc}"])
        else:
            try:
                response = build_natmod.handle_request(request)
            except Exception as exc:  # defensive: never 500 with an HTML page
                response = build_natmod.error_response(
                    [f"internal build error: {exc!r}"])
        self.send_json(response)


if __name__ == "__main__":
    if not os.path.isdir(ROOT):
        sys.exit("dist/ not found — run ./build.sh first")
    server = http.server.ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"serving {ROOT} at http://localhost:{PORT}/")
    server.serve_forever()
