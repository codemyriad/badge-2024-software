# Native C modules — developer notes & architecture

How the web editor turns `native/<mod>.c` into a `<mod>.mpy` the badge
imports, and why the pipeline is shaped the way it is. User-facing docs:
[`web/c-modules.md`](web/c-modules.md). Build service internals:
[`native-build/README.md`](native-build/README.md).

## The pinned contract

Everything ABI-relevant is pinned, together, as one string —
`TOOLCHAIN_ID = "xtensawin-mpy6.3-mp1.28.0-idf5.5.1"` (`web/src/build.js`):

| input | value | where it comes from |
|---|---|---|
| MicroPython revision | v1.28.0 (`e0e9fbb17ed6`) | `micropython` submodule pin (same commit as emfcamp release v2.2.0) |
| `.mpy` format | 6.3 (`MPY_VERSION` 6, `MPY_SUB_VERSION` 3) | `micropython/py/persistentcode.h` |
| architecture | `xtensawin` (id 10; ESP32 LX6 **and** ESP32-S3 LX7 — one arch, the loader does not distinguish them) | `py/persistentcode.h`, `tools/mpy_ld.py` |
| compiler | xtensa-esp32-elf-gcc from ESP-IDF v5.5.1 (GCC 14.2.0) | `espressif/idf:v5.5.1` container — the same image that builds the firmware |
| build recipe | `py/dynruntime.mk` + `tools/mpy_ld.py` from the pinned tree | micropython submodule |

Native `.mpy` loading is enabled in the shipped firmware out of the box:
`MICROPY_PERSISTENT_CODE_LOAD=1` + `MICROPY_EMIT_XTENSAWIN=1`
(`ports/esp32/mpconfigport.h:41,52`), code committed to executable internal
SRAM by `esp_native_code_commit()` (`ports/esp32/main.c`) with relocation,
memory protection disabled (`boards/sdkconfig.base:47`), and the tildagon
board config overrides none of it. A native module built with a *different*
`.mpy` sub-version is rejected at import with `ValueError` — fail-closed.

Change any row of the table → bump `TOOLCHAIN_ID` → every cached and
prebuilt artifact is invalidated. That constant is the cache key's salt;
never reuse artifacts across it.

## Browser-local vs server-side compilation

Two ways to run the compiler; the editor abstracts both behind one
provider chain (`web/src/build.js`): **cache → prebuilt → endpoint**, and
eventually **in-browser**.

**Server-side (shipping today, locally).** `web/serve.py` exposes
`POST /native-build/compile`; `native-build/build_natmod.py` runs the
pinned IDF container with `--network=none`, CPU/memory/pid caps, read-only
rootfs, a throwaway work dir, strict name/size validation, and argument
arrays (never shell strings). Deterministic output, content-addressed
cache, structured `{file, line, column, severity, message}` diagnostics.
It exists because it is *trivially correct*: the exact same GCC that CI
uses. Its limitation is equally plain: the public site is a static CDN
deployment — there is no public build server, by design (the editor's
zero-backend rule).

**Browser-local (primary, shipped).** **clang.wasm** (esp-clang 19.1.2
built for WebAssembly with Emscripten 5.0.3; Xtensa + wasm32 backends;
frozen in-process `-cc1` argv) emits the ELF object in a Web Worker;
**`mpy_ld.py` + pyelftools run under Pyodide** — which the editor already
ships — link it into the `.mpy` (PYTHONHASHSEED pinned). No server
anywhere, offline-capable after a ~15 MB one-time download from the
immutable same-origin `/toolchains/clang-xtensa-v1/` bundle. Two
clang-vs-gcc object deltas are handled by a pure-Python post-processor
(`native-build/browser/postprocess_natmod.py`: one section rename +
literal RELA addend folding), and one in a two-hunk patched `mpy_ld.py`
shipped in the bundle (`mpy_ld_esp_clang.patch`): **stock mpy_ld adds the
pre-existing `l32r` imm16 slot to its computed relocation, and LLVM —
unlike GCC — leaves layout garbage (`0xFFFF`) in that slot** because the
RELA addend is authoritative. Every literal load then resolved ~64 KiB
past the module's literal pool: the first `callx8` jumped wild and
watchdog-rebooted the badge. The patch computes the slot purely from the
relocation (bit-identical for GCC objects — proven by relinking the GCC
control), which also fixes clang-built *archive members* (compiler-rt)
that per-object post-processing can never reach. The fixed pipeline
passes the full QEMU battery (14/14, including a rodata/BSS-heavy
module), the browser-built artifact is byte-identical to the
QEMU-validated one, and the toolchain manifest's `runtimeValidated` flag
is the server-side kill switch that keeps the browser compiler dark if a
codegen issue ever surfaces again.

The deployed site also ships **prebuilt artifacts** for the bundled demo
projects (compiled at site-build time, content-addressed under
`natmods/<key>.json`), so the end-to-end flow — open demo, flash, run
native code on a badge — works from the CDN with zero compile
infrastructure.

## The preview runs the real C (no twin)

The live preview runs the **same** `native/<mod>.c` the badge does — there
is no hand-written Python stand-in to keep in sync. The badge preview runs
under Pyodide (CPython-in-WASM), which can't execute Xtensa code, so the
editor compiles the module to a *different* target: a WebAssembly CPython
extension, built against a shim (`native-build/browser-preview/`) that
reimplements `py/dynruntime.h` on the CPython C API. `import <mod>` in the
sim then loads the user's real, compiled C.

Fidelity is not approximate. A natmod can only touch the `dynruntime.h`
surface, routed through `mp_fun_table`; the shim implements that surface,
and on **wasm32 `mp_int_t` is 32-bit — identical to the ESP32** — so
integer overflow and every int/float/str/bytes/buffer/exception behaviour
match hardware by construction. The only things the shim can't reproduce
(defining new MicroPython object *types*, raw tagged-pointer / `mp_obj_base_t`
poking) are outside the supported API; the editor rejects modules that use
them. Both host feasibility spikes confirmed this end to end — the shim
path (22/22 proofs) and, as the documented future option, real
MicroPython-in-wasm loading a recompiled natmod against the genuine
runtime (perfect fidelity, but a weeks-long re-host of the whole simulator
with an open ASYNCIFY question).

Pipeline (`web/src/preview-build.js` + `preview-worker.js`): clang.wasm
(wasm32) compiles the module + shim runtime + a generated PyInit glue;
wasm-ld.wasm links a Pyodide side module (imports CPython symbols
dynamically, exports only `PyInit_<mod>`); the sim worker writes the `.so`
into Pyodide's FS via `install_native_module` and `import` picks it up.
Content-addressed per module (`previews/<key>.json` prebuilt for demos);
served from the immutable `/toolchains/mpy-preview-v1/` bundle behind the
same `runtimeValidated` kill switch. The swap gates on the preview compile:
while compiling the preview is "pending", a compile error pins to the C
line and the last good app stays on screen, and modules are re-injected on
every worker respawn.

## Data flow

```text
editor project (files map, web/src/files.js)
  └─ buildRequest(files)             modules + sources, canonical JSON
       └─ artifactKey = sha256(request + TOOLCHAIN_ID)
            ├─ localStorage cache    tlp.natmods.v1 (LRU)
            ├─ GET natmods/<key>.json   prebuilt, shipped with the site
            └─ POST native-build/compile
                 └─ build_natmod.py → docker(espressif/idf:v5.5.1)
                      make (py/dynruntime.mk, ARCH=xtensawin)
                      └─ mpy_ld.py → fastcode.mpy  (header M/6.3/arch10)
  artifacts (validated: names + .mpy header) feed:
    ├─ ⚡ hexpansion flash    app.py/.mpy + modules + <mod>.mpy (littlefs)
    ├─ save to badge          /apps/<name>/ over WebSerial raw REPL
    └─ project .zip download  sources + built artifacts
```

The simulator runs the C directly (see "The preview runs the real C"
above): the compiled `.so` is injected into Pyodide via
`install_native_module` and purged with the other `/live*` modules on each
swap so edits re-import. The Xtensa `.mpy` artifacts above are for the
badge only.

A `.py` module may not share a C module's name — on the badge `foo.py`
would shadow `foo.mpy` (`py/builtinimport.c`, `stat_file_py_or_mpy` tries
`.py` first), and in the preview both would claim `import foo`. The editor
rejects the collision (`files.moduleNameConflicts`).

## Testing

- `web/test-files.mjs` — bundle format, name validation (traversal,
  reserved names), store round-trips, badge-script generation compiles as
  Python even with hostile inputs.
- `web/test-runtime.mjs` — real firmware under Pyodide: multi-file swap,
  fallback import, per-edit module purge, C-stub rejection (old app keeps
  running), error attribution to file+line.
- `native-build/test_native_build.py` — mocked-compiler unit tests
  (validation, diagnostics parsing, cache invalidation, timeouts) plus
  docker-gated integration builds (`RUN_DOCKER_TESTS=1`): real .mpy,
  header check, byte-identical rebuild.
- QEMU (`esp32s3`) harness — boots the firmware image and import-tests
  generated `.mpy` files without hardware; see the scratchpad harness and
  RESULTS notes referenced in the PR.

The release requirement remains a real badge: cold boot → install app
with `fastcode.mpy` → `import fastcode; fastcode.add(20, 22) == 42`.
Everything up to that line is automated; the last step needs hardware.

### QEMU evidence (no badge required)

The QEMU harness boots the **actual Tildagon fork firmware build**
(BOARD=tildagon, patches applied, USER_C_MODULES drivers) on an emulated
ESP32-S3 with 8 MB quad PSRAM and runs a 12-test battery over UART: import
from FAT root and from `/apps/<name>/`, launcher-style package import, two
natmods in one session, re-import after `del sys.modules[...]`, soft reset
→ re-import, corrupt-header and wrong-arch `.mpy` (clean `ValueError`,
VM alive), and exception propagation out of native code. All 12 pass.
Three emulation-only deviations were needed (QEMU 9.2.2 for S3 PSRAM,
DIO flash mode, a crafted eFuse block for ADC calibration) — none touch
the module loader path.

**Upstream finding (T9):** a `.mpy` truncated *mid-stream* hangs
MicroPython v1.28.0's import in an uninterruptible C loop —
`py/persistentcode.c read_uint()` never observes EOF (`MP_READER_EOF`
truncated to a byte keeps the varint continuation bit set). Corrupt
*headers* fail cleanly; only mid-file truncation hangs. The editor's
install paths read back every byte they write, so they can't produce such
a file, but anything sideloading `.mpy` over lossy transports should
length-check first. Worth reporting upstream.
