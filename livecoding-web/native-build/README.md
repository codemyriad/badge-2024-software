# native-build — server-side compiler for badge C modules

The web editor lets a project carry C native modules (`native/<name>.c`, plus
optional `native/<name>.h` headers). The badge (ESP32-S3, MicroPython v1.28)
imports them as **dynamic native modules**: `.mpy` files produced by
MicroPython's natmod toolchain (`py/dynruntime.mk` + `tools/mpy_ld.py`),
loaded at `import` time with no firmware rebuild.

Browsers cannot produce Xtensa machine code, so compilation happens server
side. This directory is that pipeline:

| file                 | role |
|----------------------|------|
| `build_natmod.py`    | the compiler driver: JSON request in, JSON response out |
| `prebuild_demos.py`  | compiles the demo projects' native modules into dist-ready response files |
| `test_native_build.py` | unit tests (mocked backend) + docker integration tests |
| `../web/serve.py`    | exposes the driver as `POST /native-build/compile` |

## How a build works

1. The request is validated: module names must match the editor's rules
   (`^[a-z][a-z0-9_]{0,31}$`, minus a reserved-name deny list — both
   duplicated from `web/src/files.js`, keep them in sync), file paths must be
   exactly `native/<module>.c` / `native/<module>.h` (no absolute paths, no
   `..`, no subdirectories, nothing else), and sizes are capped: ≤ 8 modules,
   ≤ 16 files per module, ≤ 256 KB per file, ≤ 1 MB per request.
2. A fresh temp dir is created with one subdir per module: the sources copied
   flat (`native/foo.c` → `foo.c`) next to a generated 5-line Makefile
   (`MPY_DIR=/mpy`, `MOD=<name>`, `SRC=<name>.c`, `ARCH=xtensawin`,
   `include $(MPY_DIR)/py/dynruntime.mk`).
3. Each module is compiled by `make -j2` inside the pinned Docker image (see
   sandbox below). gcc/mpy_ld output is parsed into structured diagnostics;
   container paths are scrubbed from the raw output (`/work/<mod>/` → ``,
   `/mpy/` → `micropython/`).
4. On success the `.mpy` header is verified — `M`, format version 6, byte 2
   `0x2b` = (arch 10 `xtensawin` << 2) | sub-version 3 — before the artifact
   is base64-encoded into the response.
5. Successful responses are stored in a content-addressed cache,
   `.cache/<sha256>/response.json`, keyed by the canonical JSON of the
   validated modules + the toolchain id. Identical requests never touch
   docker again. Compile failures and infrastructure errors (timeout, docker
   down) are never cached.

## Reproducible local command

```sh
python3 livecoding-web/native-build/build_natmod.py \
    --request request.json --output response.json      # - for stdin/stdout
```

with `request.json`:

```json
{"arch": "xtensawin",
 "modules": [{"name": "fastcode",
              "sources": {"native/fastcode.c": "…C source…",
                          "native/helper.h": "…optional header…"}}]}
```

`--no-cache` skips the cache lookup (a forced fresh build; the result still
refreshes the cache). What the driver runs underneath, byte-for-byte:

```sh
docker run --rm --name tlp-natmod-<uuid> \
    --network=none --cpus=2 --memory=1g --pids-limit=256 \
    --read-only --tmpfs /tmp:rw,size=64m \
    -v <repo>/micropython:/mpy:ro -v <tmpdir>:/work -w /work/<mod> \
    --user <uid>:<gid> -e HOME=/tmp -e SOURCE_DATE_EPOCH=0 -e TZ=UTC \
    espressif/idf:v5.5.1 bash -lc 'echo __TLP_BUILD_START__; make -j2 2>&1'
```

(The sentinel echo separates the IDF environment-activation banner from real
compiler output.)

## The JSON contract

Response, always HTTP 200 from the endpoint unless the body is oversized:

```json
{"success": true,
 "artifacts": {"fastcode.mpy": "<base64>"},
 "diagnostics": [{"file": "native/fastcode.c", "line": 12, "column": 7,
                  "severity": "error", "message": "…"}],
 "rawOutput": "<full compiler output, paths scrubbed>",
 "toolchain": {"id": "idf-v5.5.1+micropython-v1.28.0+xtensawin+mpy-6.3",
               "micropython": "v1.28.0", "idf": "v5.5.1",
               "arch": "xtensawin", "mpy": "6.3"}}
```

- `severity` is `"error"` or `"warning"`; gcc notes are left in `rawOutput`
  only.
- Errors that belong to no file — mpy_ld link failures (undefined symbols,
  unsupported relocations), timeouts, invalid requests, docker unavailable —
  are diagnostics with `"file": null` and `line`/`column` null.
- `success: false` ⇒ `artifacts` is `{}` (no partial artifacts, even if a
  sibling module compiled).
- On failure with nothing parseable, a generic `build failed (exit N)`
  diagnostic points at `rawOutput`.

HTTP endpoints (`python3 web/serve.py`, still bound to 127.0.0.1):

- `POST /native-build/compile` — request JSON body (≤ 2 MB, else HTTP 413),
  returns the response above with the usual COOP/COEP headers.
- `GET /native-build/status` —
  `{"available": true, "toolchain": {…}, "docker": true|false}`; the docker
  probe (daemon up *and* image present) is cached for 60 s.

## Toolchain pinning

Everything that can influence output bytes is pinned and folded into
`toolchain.id`, which is part of the cache key — bumping any component
invalidates every cached build:

| component   | pin                              | provides |
|-------------|----------------------------------|----------|
| ESP-IDF     | `espressif/idf:v5.5.1` image     | `xtensa-esp32-elf-gcc` 14.2.0, python 3.12 + pyelftools 0.32 |
| MicroPython | submodule `micropython/` @ v1.28.0 | `py/dynruntime.mk`, `tools/mpy_ld.py`, `.mpy` format 6.3 |
| arch        | `xtensawin`                      | ESP32-S3 windowed-ABI natmods, arch id 10 |

pyelftools (needed by `mpy_ld.py`) ships inside the IDF image's Python, so
builds run fully offline — nothing is pip-installed at build time.

## Sandbox security model

Compiling attacker-supplied C means running attacker-chosen `#include`s and
gcc against them; the container is treated as hostile:

- **No network** (`--network=none`) — nothing to exfiltrate to, nothing to
  download.
- **No shell interpolation** — docker is invoked as an argv array; the only
  user-controlled string that reaches the command line is the module name,
  already regex-validated to `[a-z][a-z0-9_]{0,31}`. Source *content* only
  ever exists as files.
- **Path validation before any filesystem write** — the anchored
  `native/<name>.(c|h)` shape makes traversal (`..`, absolute paths,
  subdirectories, `\`) unexpressible, and sources are written flat into a
  fresh per-request temp dir that is deleted afterwards.
- **Least filesystem** — read-only root FS, tmpfs `/tmp` (64 MB), micropython
  tree mounted read-only; the only writable bind is the per-request temp dir.
- **Least privilege** — runs as the invoking uid:gid, not root.
- **Bounded resources** — 2 CPUs, 1 GB RAM, 256 pids, 120 s wall clock. On
  timeout the client is killed *and* the named container is `docker rm -f`'d,
  so no orphans survive.
- **Size caps** before anything is written (256 KB/file, 1 MB/request,
  2 MB HTTP body).

## Determinism

Two consecutive builds of the same source are byte-identical (asserted by
`TestDockerIntegration.test_real_build_header_and_determinism` on every
integration run). Verified beyond the test: artifacts built from different
temp directories, on different days, match byte-for-byte. This is expected —
gcc `-Os` output for C sources has no timestamp/randomness inputs
(`SOURCE_DATE_EPOCH=0` and `TZ=UTC` are exported anyway as a belt-and-braces
measure against `__DATE__`-style macros in user code), `mpy_ld.py` lays out
the file purely from ELF content, and the one embedded name qstr is the
constant `build/<mod>.native.mpy` path, identical in every build. No
nondeterminism was found in `dynruntime.mk` output.

## Prebuilt demo artifacts

```sh
python3 livecoding-web/native-build/prebuild_demos.py
```

scans `livecoding-web/*/native/*.c` (one module per `.c`; every `.h` in that
demo's `native/` is shared with every module of the demo), compiles each demo
project through the same `handle_request()` path, and writes
`out/<sha256-of-canonical-request>.json` — the full success response, exactly
what the compile endpoint would return, so the deployed web app can fetch
prebuilt responses by hash from static hosting with no compile server.
It prints a `{demo_id: hash}` mapping on stdout (the web `build.sh` consumes
this; empty mapping when no demos carry native code). `out/` and `.cache/`
are gitignored.

## Tests

```sh
python3 livecoding-web/native-build/test_native_build.py                    # mocked backend
RUN_DOCKER_TESTS=1 python3 livecoding-web/native-build/test_native_build.py # + real builds
```

The unit tests mock the docker backend and cover validation (traversal
attacks, reserved names, size caps — including a check that the deny list
still matches `files.js`), diagnostics parsing against captured real gcc and
mpy_ld output, cache hit/miss/invalidation, timeout and container-cleanup
behavior, multi-module requests, the CLI, and both serve.py endpoints. The
integration tests do three real docker builds: a good module (header bytes +
byte-identical rebuild), a syntax error (structured line/column diagnostic),
and an undefined symbol (mpy_ld diagnostic).
