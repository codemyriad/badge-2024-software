#!/usr/bin/env python3
"""build_natmod.py — server-side compiler driver for Tildagon native modules.

Takes a JSON request describing one or more C modules (the editor's
``native/<name>.c`` / ``native/<name>.h`` files), compiles each one to a
MicroPython *dynamic native module* (``<name>.mpy``, arch xtensawin) inside a
locked-down Docker container, and returns a JSON response with base64
artifacts and structured compiler diagnostics.

Stdlib only.  CLI:

    python3 build_natmod.py --request request.json --output response.json

``-`` for either path means stdin/stdout.  ``--no-cache`` forces a rebuild
(the fresh result still refreshes the cache).

Request:

    {"arch": "xtensawin",
     "modules": [{"name": "fastcode",
                  "sources": {"native/fastcode.c": "<text>",
                              "native/helper.h": "<text>"}}]}

Response:

    {"success": bool,
     "artifacts": {"fastcode.mpy": "<base64>"},
     "diagnostics": [{"file": "native/fastcode.c", "line": 12, "column": 7,
                      "severity": "error"|"warning", "message": "..."}],
     "rawOutput": "<compiler output, host/container paths scrubbed>",
     "toolchain": {"id": "...", "micropython": "v1.28.0", "idf": "v5.5.1",
                   "arch": "xtensawin", "mpy": "6.3"}}

Toolchain errors that don't belong to a file (mpy_ld link errors, timeouts,
docker unavailable) appear as diagnostics with ``"file": null``.
"""

import argparse
import base64
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import uuid

# --- toolchain pin -----------------------------------------------------------

NATIVE_BUILD_DIR = os.path.dirname(os.path.abspath(__file__))
MICROPYTHON_DIR = os.path.abspath(
    os.path.join(NATIVE_BUILD_DIR, os.pardir, os.pardir, "micropython")
)

DOCKER_IMAGE = "espressif/idf:v5.5.1"  # ships xtensa-esp32-elf-gcc 14.2.0 + pyelftools
IDF_VERSION = "v5.5.1"
MICROPYTHON_VERSION = "v1.28.0"  # the micropython/ submodule pin; .mpy format 6.3
MPY_FORMAT = "6.3"
ARCH = "xtensawin"

# Stable identifier for this exact toolchain; part of the cache key, so any
# bump here invalidates every cached artifact.
TOOLCHAIN_ID = "idf-v5.5.1+micropython-v1.28.0+xtensawin+mpy-6.3"

# .mpy header for this toolchain: 'M', version 6, byte2 = arch << 2 | sub-version.
MPY_VERSION_BYTE = 6
MPY_SUB_VERSION = 3
MPY_ARCH_XTENSAWIN = 10

BUILD_TIMEOUT = 120  # seconds of `docker run` per module

# --- request limits ----------------------------------------------------------

MAX_MODULES = 8
MAX_FILES_PER_MODULE = 16
MAX_FILE_BYTES = 256 * 1024
MAX_TOTAL_BYTES = 1024 * 1024
MAX_FILE_NAME_LEN = 64

# --- naming rules -------------------------------------------------------------
# KEEP IN SYNC with livecoding-web/web/src/files.js (RESERVED_MODULES and
# MODULE_RE there) — the server must reject exactly what the editor rejects.

RESERVED_MODULES = frozenset({
    "app", "ctx", "display", "main", "boot", "sim", "chost",
    "sys", "os", "io", "gc", "time", "math", "cmath", "json", "re", "random",
    "struct", "binascii", "hashlib", "heapq", "select", "socket", "ssl",
    "asyncio", "machine", "micropython", "network", "bluetooth", "esp", "esp32",
    "framebuf", "collections", "errno", "platform", "array", "builtins",
    "events", "system", "frontboards", "tildagon", "tildagonos", "imu", "ota",
    "power", "settings", "shapes", "wifi", "requests", "neopixel", "mip",
    "aioble", "aiorepl", "typing",
})

MODULE_RE = re.compile(r"^[a-z][a-z0-9_]{0,31}$")
SOURCE_RE = re.compile(r"^native/([^/]+)\.(c|h)$")


def module_name_error(name):
    """Mirror of files.js moduleNameError(): None if fine, else a reason."""
    if not isinstance(name, str) or not name:
        return "give the module a name"
    if not MODULE_RE.fullmatch(name):
        return ("module names are lowercase letters, digits and _ "
                "(starting with a letter, max 32 chars)")
    if name in RESERVED_MODULES:
        return f"“{name}” already exists on the badge — pick another name"
    return None


def source_name_error(name):
    """Validate a source path: only native/<module>.c or native/<module>.h.

    Everything else — absolute paths, .., subdirectories, other extensions —
    fails the anchored regex (the single path segment may not contain '/').
    """
    if not isinstance(name, str) or not name:
        return "empty file name"
    if len(name) > MAX_FILE_NAME_LEN:
        return "file name too long"
    m = SOURCE_RE.fullmatch(name)
    if not m:
        return f"{name}: expected native/<module>.c or native/<module>.h"
    err = module_name_error(m.group(1))
    return f"{name}: {err}" if err else None


# --- response helpers ----------------------------------------------------------

def toolchain_info():
    return {
        "id": TOOLCHAIN_ID,
        "micropython": MICROPYTHON_VERSION,
        "idf": IDF_VERSION,
        "arch": ARCH,
        "mpy": MPY_FORMAT,
    }


def make_diag(message, file=None, line=None, column=None, severity="error"):
    return {"file": file, "line": line, "column": column,
            "severity": severity, "message": message}


def error_response(messages, raw_output=""):
    """A failed response from plain message strings (no file attribution)."""
    return {
        "success": False,
        "artifacts": {},
        "diagnostics": [make_diag(m) for m in messages],
        "rawOutput": raw_output,
        "toolchain": toolchain_info(),
    }


# --- request validation ----------------------------------------------------------

def validate_request(request):
    """Return (modules, errors).  modules is a normalized list of
    {"name": str, "sources": {path: text}}; errors is a list of message
    strings (non-empty means the request is rejected outright)."""
    if not isinstance(request, dict):
        return None, ["request must be a JSON object"]
    arch = request.get("arch")
    if arch != ARCH:
        return None, [f"unsupported arch {arch!r} — this builder only targets {ARCH!r}"]
    raw_modules = request.get("modules")
    if not isinstance(raw_modules, list):
        return None, ["request.modules must be a list"]
    if not raw_modules:
        return None, ["request contains no modules"]
    if len(raw_modules) > MAX_MODULES:
        return None, [f"too many modules ({len(raw_modules)} > {MAX_MODULES})"]

    errors = []
    modules = []
    seen_names = set()
    total_bytes = 0
    for i, mod in enumerate(raw_modules):
        label = f"modules[{i}]"
        if not isinstance(mod, dict):
            errors.append(f"{label}: must be an object")
            continue
        name = mod.get("name")
        err = module_name_error(name)
        if err:
            errors.append(f"{label}: {err}")
            continue
        label = f"module {name}"
        if name in seen_names:
            errors.append(f"{label}: duplicate module name")
            continue
        seen_names.add(name)

        sources = mod.get("sources")
        if not isinstance(sources, dict) or not sources:
            errors.append(f"{label}: sources must be a non-empty object")
            continue
        if len(sources) > MAX_FILES_PER_MODULE:
            errors.append(f"{label}: too many files "
                          f"({len(sources)} > {MAX_FILES_PER_MODULE})")
            continue

        ok = True
        for path, text in sources.items():
            perr = source_name_error(path)
            if perr:
                errors.append(f"{label}: {perr}")
                ok = False
                continue
            if not isinstance(text, str):
                errors.append(f"{label}: {path}: content must be a string")
                ok = False
                continue
            size = len(text.encode("utf-8"))
            if size > MAX_FILE_BYTES:
                errors.append(f"{label}: {path}: file too large "
                              f"({size} bytes > {MAX_FILE_BYTES})")
                ok = False
                continue
            total_bytes += size
        if not ok:
            continue

        c_files = sorted(p for p in sources if p.endswith(".c"))
        if f"native/{name}.c" not in c_files:
            errors.append(f"{label}: missing native/{name}.c")
            continue
        if len(c_files) > 1:
            extra = [p for p in c_files if p != f"native/{name}.c"]
            errors.append(f"{label}: only native/{name}.c is compiled — "
                          f"move code from {', '.join(extra)} into headers "
                          f"or separate modules")
            continue

        modules.append({"name": name, "sources": dict(sources)})

    if total_bytes > MAX_TOTAL_BYTES:
        errors.append(f"request too large ({total_bytes} bytes > {MAX_TOTAL_BYTES})")
    return (modules if not errors else None), errors


# --- content-addressed cache ------------------------------------------------------

def request_hash(modules):
    """sha256 over canonical JSON of the validated modules + toolchain id.
    Module order and source-map key order do not affect the hash."""
    canon = {
        "modules": [
            {"name": m["name"],
             "sources": {k: m["sources"][k] for k in sorted(m["sources"])}}
            for m in sorted(modules, key=lambda m: m["name"])
        ],
        "toolchainId": TOOLCHAIN_ID,
    }
    blob = json.dumps(canon, sort_keys=True, separators=(",", ":"),
                      ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(blob).hexdigest()


def default_cache_root():
    return os.path.join(NATIVE_BUILD_DIR, ".cache")


def cache_lookup(digest, cache_root):
    path = os.path.join(cache_root, digest, "response.json")
    try:
        with open(path, "r", encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def cache_store(digest, response, cache_root):
    entry_dir = os.path.join(cache_root, digest)
    os.makedirs(entry_dir, exist_ok=True)
    tmp = os.path.join(entry_dir, f".response.json.tmp{os.getpid()}")
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(response, f)
    os.replace(tmp, os.path.join(entry_dir, "response.json"))


# --- docker backend ---------------------------------------------------------------

class BuildTimeout(Exception):
    """Raised by a backend when the compile step exceeded its time budget."""

    def __init__(self, output=""):
        super().__init__("build timed out")
        self.output = output


class BackendUnavailable(Exception):
    """Raised by a backend when it cannot run at all (docker missing...)."""


# Everything before this marker in container stdout is IDF entrypoint noise
# (environment activation banner), not compiler output.
OUTPUT_SENTINEL = "__TLP_BUILD_START__"

MAKEFILE_TEMPLATE = """\
# generated by build_natmod.py — do not edit
MPY_DIR = /mpy
MOD = {name}
SRC = {name}.c
ARCH = {arch}
include $(MPY_DIR)/py/dynruntime.mk
"""


class DockerBackend:
    """Runs `make` for one module dir inside the pinned ESP-IDF image.

    The sandbox: no network, read-only rootfs, tmpfs /tmp, cpu/memory/pid
    limits, non-root uid, micropython tree mounted read-only.  All docker
    arguments are passed as an argv list — no shell ever sees user data
    (module names are regex-validated [a-z][a-z0-9_]{0,31} before they reach
    the -w path).  pyelftools (needed by tools/mpy_ld.py) is already present
    in the image's Python, so --network=none costs nothing.
    """

    def __init__(self, image=DOCKER_IMAGE, micropython_dir=MICROPYTHON_DIR,
                 timeout=BUILD_TIMEOUT):
        self.image = image
        self.micropython_dir = micropython_dir
        self.timeout = timeout

    def __call__(self, mod_name, work_root):
        container = "tlp-natmod-" + uuid.uuid4().hex[:12]
        cmd = [
            "docker", "run", "--rm", "--name", container,
            "--network=none",
            "--cpus=2", "--memory=1g", "--pids-limit=256",
            "--read-only", "--tmpfs", "/tmp:rw,size=64m",
            "-v", f"{self.micropython_dir}:/mpy:ro",
            "-v", f"{work_root}:/work",
            "-w", f"/work/{mod_name}",
            "--user", f"{os.getuid()}:{os.getgid()}",
            "-e", "HOME=/tmp",
            "-e", "SOURCE_DATE_EPOCH=0",
            "-e", "TZ=UTC",
            self.image,
            "bash", "-lc", f"echo {OUTPUT_SENTINEL}; make -j2 2>&1",
        ]
        try:
            proc = subprocess.run(
                cmd, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                timeout=self.timeout, text=True, errors="replace",
            )
        except FileNotFoundError:
            raise BackendUnavailable("docker is not installed on this host")
        except subprocess.TimeoutExpired as exc:
            # subprocess killed the docker *client*; the container keeps
            # running until we remove it by name.
            subprocess.run(["docker", "rm", "-f", container],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           timeout=30, check=False)
            raise BuildTimeout(_decode(exc.stdout)) from None
        return proc.returncode, _strip_banner(proc.stdout or "")


def _decode(data):
    if data is None:
        return ""
    if isinstance(data, bytes):
        return data.decode("utf-8", errors="replace")
    return data


def _strip_banner(text):
    """Drop the IDF entrypoint activation banner: keep only what follows the
    sentinel echo (i.e. the actual make/compiler output)."""
    marker = OUTPUT_SENTINEL + "\n"
    idx = text.find(marker)
    return text[idx + len(marker):] if idx >= 0 else text


def docker_available(image=DOCKER_IMAGE):
    """True when docker runs and the pinned image is present locally."""
    try:
        proc = subprocess.run(
            ["docker", "image", "inspect", image],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=15,
        )
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return False
    return proc.returncode == 0


# --- output parsing ---------------------------------------------------------------

# gcc: "<file>:<line>:<col>: severity: message" (column occasionally absent).
GCC_DIAG_RE = re.compile(
    r"^([A-Za-z0-9_][A-Za-z0-9_./-]*\.[ch]):(\d+):(?:(\d+):)?\s*"
    r"(fatal error|error|warning):\s*(.*)$"
)
# mpy_ld failures surface as "LinkError: ..." (or a bare python exception).
TOOL_ERROR_RE = re.compile(r"^([A-Za-z]*Error):\s*(.*)$")


def scrub_output(text, mod_name):
    """Remove container paths: build happens in /work/<mod>, micropython is
    mounted at /mpy.  Host paths never appear (make runs in the container)."""
    text = text.replace(f"/work/{mod_name}/", "")
    text = text.replace("/work/", "")
    text = text.replace("/mpy/", "micropython/")
    return text


def parse_diagnostics(output, module):
    """Structured diagnostics from (already scrubbed) compiler output for one
    module.  gcc file paths are mapped back to the request's native/... paths;
    tool errors (mpy_ld link failures etc.) carry file=None."""
    sources = module["sources"]
    diags = []
    for line in output.splitlines():
        m = GCC_DIAG_RE.match(line)
        if m:
            fname, lineno, col, severity, message = m.groups()
            base = os.path.basename(fname)
            request_path = f"native/{base}"
            diags.append(make_diag(
                message,
                file=request_path if request_path in sources else fname,
                line=int(lineno),
                column=int(col) if col is not None else None,
                severity="error" if severity.endswith("error") else "warning",
            ))
            continue
        m = TOOL_ERROR_RE.match(line)
        if m:
            kind, message = m.groups()
            diags.append(make_diag(f"{kind}: {message}"))
    return diags


# --- .mpy header check -------------------------------------------------------------

def mpy_header_error(data):
    """None if data starts with a valid header for this toolchain
    (M / version 6 / sub-version 3 / arch 10 = xtensawin), else a reason."""
    if len(data) < 4 or data[0:1] != b"M":
        return "output is not a .mpy file"
    if data[1] != MPY_VERSION_BYTE:
        return f".mpy version {data[1]} (expected {MPY_VERSION_BYTE})"
    if data[2] & 0x03 != MPY_SUB_VERSION:
        return f".mpy sub-version {data[2] & 0x03} (expected {MPY_SUB_VERSION})"
    if data[2] >> 2 != MPY_ARCH_XTENSAWIN:
        return f".mpy arch {data[2] >> 2} (expected {MPY_ARCH_XTENSAWIN} xtensawin)"
    return None


# --- the build ---------------------------------------------------------------------

def write_module_dir(work_root, module):
    """Materialize one module: <work_root>/<name>/ with a generated Makefile
    and the sources copied flat (native/foo.c -> foo.c)."""
    name = module["name"]
    mod_dir = os.path.join(work_root, name)
    os.makedirs(mod_dir)
    with open(os.path.join(mod_dir, "Makefile"), "w", encoding="utf-8") as f:
        f.write(MAKEFILE_TEMPLATE.format(name=name, arch=ARCH))
    for path, text in module["sources"].items():
        flat = os.path.basename(path)  # validated: native/<name>.(c|h)
        with open(os.path.join(mod_dir, flat), "w", encoding="utf-8") as f:
            f.write(text)
    return mod_dir


def handle_request(request, use_cache=True, backend=None, cache_root=None):
    """Compile a request dict; return the response dict (never raises for
    user errors — everything is reported in-band)."""
    modules, errors = validate_request(request)
    if errors:
        return error_response(errors)

    if cache_root is None:
        cache_root = default_cache_root()
    digest = request_hash(modules)
    if use_cache:
        cached = cache_lookup(digest, cache_root)
        if cached is not None:
            return cached

    if backend is None:
        backend = DockerBackend()

    work_root = tempfile.mkdtemp(prefix="natmod-")
    artifacts = {}
    diagnostics = []
    raw_parts = []
    success = True
    infra_failure = False  # timeouts / missing docker: never cached
    try:
        for module in modules:
            write_module_dir(work_root, module)
        for module in modules:
            name = module["name"]
            prefix = f"=== {name} ===\n" if len(modules) > 1 else ""
            try:
                returncode, output = backend(name, work_root)
            except BuildTimeout as exc:
                success = False
                infra_failure = True
                diagnostics.append(make_diag(
                    f"module {name}: build timed out after {BUILD_TIMEOUT}s"))
                raw_parts.append(prefix + scrub_output(exc.output, name))
                break
            except BackendUnavailable as exc:
                success = False
                infra_failure = True
                diagnostics.append(make_diag(f"build backend unavailable: {exc}"))
                break

            output = scrub_output(output, name)
            raw_parts.append(prefix + output)
            mod_diags = parse_diagnostics(output, module)
            diagnostics.extend(mod_diags)

            if returncode != 0:
                success = False
                if not any(d["severity"] == "error" for d in mod_diags):
                    diagnostics.append(make_diag(
                        f"module {name}: build failed (exit {returncode}) — "
                        f"see rawOutput"))
                continue

            mpy_path = os.path.join(work_root, name, f"{name}.mpy")
            try:
                with open(mpy_path, "rb") as f:
                    data = f.read()
            except OSError:
                success = False
                diagnostics.append(make_diag(
                    f"module {name}: build reported success but produced no "
                    f"{name}.mpy"))
                continue
            header_err = mpy_header_error(data)
            if header_err:
                success = False
                diagnostics.append(make_diag(
                    f"module {name}: bad artifact — {header_err}"))
                continue
            artifacts[f"{name}.mpy"] = base64.b64encode(data).decode("ascii")
    finally:
        shutil.rmtree(work_root, ignore_errors=True)

    response = {
        "success": success,
        "artifacts": artifacts if success else {},
        "diagnostics": diagnostics,
        "rawOutput": "".join(raw_parts),
        "toolchain": toolchain_info(),
    }
    # Cache only completed successful builds: compile failures are what users
    # iterate on (the source changes anyway) and infra failures are transient.
    if success and not infra_failure:
        try:
            cache_store(digest, response, cache_root)
        except OSError:
            pass  # cache is an optimization, never a failure mode
    return response


# --- CLI ---------------------------------------------------------------------------

def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--request", required=True,
                        help="request JSON file, or - for stdin")
    parser.add_argument("--output", required=True,
                        help="response JSON file, or - for stdout")
    parser.add_argument("--no-cache", action="store_true",
                        help="skip the build cache lookup (result still stored)")
    args = parser.parse_args(argv)

    if args.request == "-":
        raw = sys.stdin.read()
    else:
        with open(args.request, "r", encoding="utf-8") as f:
            raw = f.read()

    try:
        request = json.loads(raw)
    except ValueError as exc:
        response = error_response([f"malformed request JSON: {exc}"])
    else:
        response = handle_request(request, use_cache=not args.no_cache)

    text = json.dumps(response, indent=2) + "\n"
    if args.output == "-":
        sys.stdout.write(text)
    else:
        with open(args.output, "w", encoding="utf-8") as f:
            f.write(text)
    return 0


if __name__ == "__main__":
    sys.exit(main())
