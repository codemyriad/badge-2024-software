#!/usr/bin/env python3
"""prebuild_demos.py — compile the demo projects' native modules ahead of time.

Scans livecoding-web/*/native/*.c (each demo directory may carry C modules
alongside its app.py), compiles every demo project through the same pipeline
as the live endpoint, and writes dist-ready JSON files:

    livecoding-web/native-build/out/<sha256-of-canonical-request>.json

Each file is the full success response (artifacts, diagnostics, toolchain) —
byte-compatible with what POST /native-build/compile would return, so the web
app can fetch a prebuilt response by hash without a compile server.  The
web build.sh calls this script and copies out/ into dist.

Prints a {demo_id: hash} JSON mapping on stdout; progress goes to stderr.
Demos with no native/ directory are skipped; no demos at all is fine (empty
mapping, exit 0).  Any failed demo build exits non-zero.
"""

import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import build_natmod

LIVECODING_DIR = os.path.abspath(
    os.path.join(os.path.dirname(os.path.abspath(__file__)), os.pardir)
)
OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "out")


def demo_request(native_dir):
    """Build a compile request from one demo's native/ directory: one module
    per .c file; every .h in the directory is shared with every module."""
    entries = sorted(os.listdir(native_dir))
    c_files = [e for e in entries if e.endswith(".c")]
    h_files = [e for e in entries if e.endswith(".h")]
    if not c_files:
        return None
    headers = {}
    for h in h_files:
        with open(os.path.join(native_dir, h), "r", encoding="utf-8") as f:
            headers[f"native/{h}"] = f.read()
    modules = []
    for c in c_files:
        with open(os.path.join(native_dir, c), "r", encoding="utf-8") as f:
            sources = {f"native/{c}": f.read()}
        sources.update(headers)
        modules.append({"name": c[:-2], "sources": sources})
    return {"arch": build_natmod.ARCH, "modules": modules}


def main():
    mapping = {}
    failures = []
    for entry in sorted(os.listdir(LIVECODING_DIR)):
        native_dir = os.path.join(LIVECODING_DIR, entry, "native")
        if not os.path.isdir(native_dir):
            continue
        request = demo_request(native_dir)
        if request is None:
            continue
        print(f"building {entry} "
              f"({len(request['modules'])} module(s))...", file=sys.stderr)
        response = build_natmod.handle_request(request)
        if not response["success"]:
            failures.append(entry)
            for diag in response["diagnostics"]:
                where = diag["file"] or "<toolchain>"
                print(f"  {entry}: {where}: {diag['message']}", file=sys.stderr)
            continue
        modules, errors = build_natmod.validate_request(request)
        assert not errors  # a successful build implies a valid request
        digest = build_natmod.request_hash(modules)
        os.makedirs(OUT_DIR, exist_ok=True)
        out_path = os.path.join(OUT_DIR, f"{digest}.json")
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump(response, f)
        mapping[entry] = digest
        print(f"  {entry} -> out/{digest}.json", file=sys.stderr)

    print(json.dumps(mapping, indent=2, sort_keys=True))
    if failures:
        print(f"FAILED: {', '.join(failures)}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
