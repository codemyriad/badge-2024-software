#!/usr/bin/env python3
"""Dev server for the playground: static files from ./dist with the right
mime types, no caching, and cross-origin isolation headers (COOP/COEP).

The playground itself does not need SharedArrayBuffer, but serving
cross-origin-isolated keeps it ready for pyodide.setInterruptBuffer (instant
Ctrl-C into runaway Python instead of a worker reboot) and mirrors what the
production host (BunnyCDN) is configured to send.

Also exposes the native-module compile service (see ../native-build/):
POST /native-build/compile and GET /native-build/status.

Usage: python3 serve.py [port]   (default 8343)
"""
import http.server
import json
import os
import sys
import threading
import time

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 8343
ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "dist")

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
        super().do_GET()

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
