# browser-preview — client-side C compile for the live preview

The badge build path (`../`, `build_natmod.py`) turns a user's `native/<mod>.c`
into an **Xtensa `.mpy`** for the real ESP32-S3, server-side in Docker. This
directory documents the parallel **browser preview** path: the same UNCHANGED
`native/<mod>.c` is compiled — entirely in the browser, no server — into a
**Pyodide-loadable CPython 3.14 wasm side module**, so the simulator's live
preview runs the user's *real* C instead of a Python twin.

Two wasm tools do it, with **no emscripten driver and no Pyodide at build time**:

| stage | tool | in |→| out |
|-------|------|----|--|-----|
| compile | `clang.wasm` (esp-clang 19.1.2 / LLVM 19.1.2), `-cc1` | `.c` → | `.o` (wasm32 PIC object) |
| link | `wasm-ld.wasm` (LLVM 19.1.2, lld *wasm* flavor) | `.o…` → | `.so` (wasm side module) |

The `.so` is a plain wasm shared library: its undefined CPython symbols are
`import-dynamic` (resolved by the sim's Pyodide at load) and it exports only
`PyInit_<mod>` (+ `__wasm_call_ctors`). The simulator writes it into Pyodide's
FS and `import`s it.

The consumer is `web/src/preview-worker.js` (already written; do not edit here).
This directory is the toolchain half: how the bundle it fetches was built.

## The shim's role

The badge's `native/<mod>.c` is written against MicroPython's
`py/dynruntime.h` and expects MicroPython's runtime (`mp_fun_table`, 32-bit
`mp_int_t`, single-precision floats, `mp_raise_*`, the buffer protocol…). Pyodide
is **CPython**, which has none of that. Bridging is the **mpshim**:

- **`shim/py/dynruntime.h`** — a drop-in, deliberately **Python.h-free**
  replacement for MicroPython's header. The user TU sees only opaque types and
  `mpshim_*` declarations (exactly as the real header routes everything through
  `mp_fun_table`). Keeping `<Python.h>` out of the user TU is essential: it would
  drag in libc symbols (`read`, `write`, `access`…) that collide with natmod
  function names.
- **`shim/mpshim_runtime.c`** — the *only* translation unit that includes
  `<Python.h>`. It implements the dynruntime API on the CPython C API:
  `mpshim_new_int` (32-bit-faithful), `mpshim_get_float` (narrows to float32),
  `mp_raise_*` (→ `PyErr_Set*` + a `setjmp`/`longjmp` non-local exit), the buffer
  protocol (→ `PyObject_GetBuffer`), list/tuple boundary conversion, and a
  `PyCFunction` trampoline.
- A tiny generated **`<mod>_glue.c`** (`PyInit_<mod>` → `mpshim_init_module`)
  and a generated **`<mod>_qstr.h`** (each `MP_QSTR_foo` → `#define … "foo"`).
  The worker synthesises both; the user's `.c` is never modified.

Fidelity target is MicroPython v1.28.0 / xtensawin: 32-bit machine word,
two's-complement int overflow, single-precision floats — so the preview matches
the badge, not host CPython. (Proven: `add(2e9, 2e9) == -294967296`, and
`scale(0.1, 3.0)` equals the float32 reference, not the double.)

## Bundle layout — `protogon:protogon/toolchains/mpy-preview-v1/`

Served at `https://protogon.codemyriad.io/toolchains/mpy-preview-v1/`.

| file | bytes | what |
|------|------:|------|
| `wasm-ld.mjs` | 70,588 | ES6 glue for the linker (`createLLD()` factory, default export) |
| `wasm-ld.wasm.gz` | 8,283,165 | the linker, gzip-9 (raw 21,902,460; the worker gunzips) |
| `preview-sysroot.tar.gz` | 486,910 | headers + shim (see below) |
| `cc1-args-wasm.json` | 3,800 | frozen `cc1` (compile) + `ld` (link) arg-vector templates |
| `MANIFEST.json` | 1,907 | versions + `{file: {bytes, sha256}}` + `runtimeValidated` kill-switch |

**`clang.wasm` is NOT in this bundle.** It is **byte-identical** to
`toolchains/clang-xtensa-v1/clang.wasm` (raw sha256
`c7341e11…`; `clang.mjs` identical too), which the badge-build path already
ships. Re-uploading it would be a second 14 MB download on a *different* URL
(browser cache is keyed by URL). The preview pipeline therefore points
`clang.mjs` / `clang.wasm.gz` at the **clang-xtensa-v1** URLs (recorded in this
bundle's `MANIFEST.json → clang`), so the browser reuses the already-cached copy.

`preview-sysroot.tar.gz` unpacks to (worker mounts it at `/sysroot/`):

```
clang-resource/include/…   24 LLVM-19 builtin headers   -> clang -resource-dir
emscripten-sysroot/…       47 emscripten wasm32 musl/libc headers -> -internal-isystem
pyinc/…                    CPython 3.14 headers (Python.h) -> -I  (shim/glue only)
shim/py/dynruntime.h       the drop-in header            -> -I
shim/mpshim_runtime.c      the runtime TU (compiled per build)
manifest.json              describes the roots + placeholders
```

The header set is the **minimal closure**: `clang.wasm -M` over the proof
natmods *plus* a headroom TU that `#include`s every common C header, so the
transitive `bits/` deps resolve. No libc or libpython **archive** is shipped —
the link resolves CPython symbols dynamically, so none is needed.

## Reproducible build

Work root `/mnt/ai/apps/clang-wasm-build` (the existing LLVM tree from the
`clang-xtensa-v1` work), mounted `/work` in the `clangwasm-build:1` container
(`emscripten/emsdk:5.0.3` + ninja). Stage-1 host tblgens and the emscripten
`build-wasm/` tree already exist from the clang build.

### 1. Build `wasm-ld` (the `lld` wasm tool) to wasm — `build-wasm-ld.sh`

Re-run cmake on the existing `build-wasm/` to add `lld` to the enabled
projects, then build only the `lld` target (most of LLVM was already compiled
for `clang`, so this is fast — lld sources + one final wasm link):

```sh
# reconfigure: LLVM_ENABLE_PROJECTS="clang;lld", same emscripten link flags as clang
docker run --rm -u $(id -u):$(id -g) -e HOME=/tmp -v $PWD:/work -w /work \
    clangwasm-build:1 bash /work/stage2-lld.sh          # (this dir's build-wasm-ld.sh)
# build the tool
docker run --rm -u $(id -u):$(id -g) -e HOME=/tmp -e EM_CACHE=/work/emcache \
    -v $PWD:/work -w /work clangwasm-build:1 \
    ninja -C /work/build-wasm -j6 lld
# -> build-wasm/bin/lld.wasm (21,902,460) + lld.js (ES6 glue)
```

Emscripten link flags (identical to `clang.mjs`, in `build-wasm-ld.sh`):
`MODULARIZE=1 EXPORT_ES6=1 EXPORT_NAME=createLLD ENVIRONMENT=web,worker,node
ALLOW_MEMORY_GROWTH=1 MAXIMUM_MEMORY=4GB EXPORTED_RUNTIME_METHODS=FS,callMain
EXPORTED_FUNCTIONS=_main INVOKE_RUN=0 EXIT_RUNTIME=0 -Oz`.

The `lld` binary is the multiplexer: it dispatches to `wasm-ld` when invoked
with **`-flavor wasm`** as the first arg (argv[0] under `callMain` is not
`wasm-ld`, so `-flavor wasm` is required — it is the first entry of the `ld`
template in `cc1-args-wasm.json`). Package it:

```sh
cp build-wasm/bin/lld.js  wasm-ld.mjs
cp build-wasm/bin/lld.wasm wasm-ld.wasm
sed -i 's/lld\.wasm/wasm-ld.wasm/g' wasm-ld.mjs   # self-consistent renamed binary
gzip -9 -k wasm-ld.wasm
```

### 2. Compile + link a module (what the worker does)

Per translation unit, using `cc1-args-wasm.json → cc1` (fill `{IN} {OUT}
{QSTR}`; sysroot mounted at `/sysroot`, work in `/work`):

```
clang.wasm -cc1 -triple wasm32-unknown-emscripten -O2 -emit-obj \
  -mrelocation-model pic -pic-level 2 -fvisibility=hidden -fwrapv \
  -target-feature +mutable-globals -target-feature +exception-handling \
  -target-feature +multivalue -target-feature +reference-types \
  -exception-model=wasm -mllvm -wasm-enable-eh -mllvm -wasm-enable-sjlj \
  -mllvm -combiner-global-alias-analysis=false -mllvm -disable-lsr \
  -resource-dir /sysroot/clang-resource \
  -internal-isystem /sysroot/clang-resource/include \
  -internal-isystem /sysroot/emscripten-sysroot \
  -I /sysroot/shim -I /sysroot/pyinc -D EMSCRIPTEN \
  -include <mod>.qstr.h -o <tu>.o -x c <tu>.c
```

for the three TUs: `<mod>.user.c`, `mpshim_runtime.c`, `<mod>.glue.c`. Then link
(`cc1-args-wasm.json → ld`, fill `{OUT}`, then append the object basenames):

```
wasm-ld -flavor wasm --experimental-pic --unresolved-symbols=import-dynamic \
  -shared --export-dynamic --export=__wasm_call_ctors --strip-debug \
  -o <mod>.so  <mod>.o mpshim_runtime.o <mod>.glue.o
```

**Derivation / two dropped flags.** Both vectors were frozen from
`emcc -v` on emscripten 5.0.3 for a `-sSIDE_MODULE=1 -fwasm-exceptions
-sSUPPORT_LONGJMP=wasm` build (that emcc ships **clang-23**). Two args from the
clang-23/lld-19… lines are **LLVM-23-only** and were dropped because LLVM 19
makes them the default: clang `-mllvm -wasm-use-legacy-eh` (legacy wasm-EH is
the only model in LLVM 19) and wasm-ld `--no-stack-first`. Nothing else changed;
emcc's `-mllvm` LTO flags (`-wasm-enable-sjlj/-eh/…`) that are codegen-relevant
are kept, its `-L` search paths are dropped (no `-l` archive is linked), and the
post-link `wasm-opt`/`llvm-objcopy` steps are **not** reproduced (they are size
optimisation, not correctness — the raw wasm-ld side module loads and runs).

> **Invocation requirement (worker):** clang.wasm must be a **fresh
> `createClang()` instance per translation unit.** `-exception-model=wasm`
> requires an `-mllvm` wasm-EH/SjLj backend flag, and clang.wasm tears down
> LLVM's `cl::opt` registry after each `callMain`, so those flags are rejected
> on a *second* `callMain` of one instance ("Unknown command line argument
> '-wasm-enable-eh'"). One instance → one compile. wasm-ld has no such
> constraint (one instance per link is fine).

## Validation

`node`-Pyodide 314.0.2 (CPython 3.14.2), all through the shipped bundle
(clang.wasm + wasm-ld.wasm, no emcc, no wasm-opt): the 9 proof natmods
(`fastcode`, `features0/1`, `bufmod`, `excmod`, `floatmod`, naive/faithful
variants) build and pass all 22 assertions — value correctness, 32-bit int
overflow fidelity, float32 fidelity, struct-layout access, in-place buffer
mutation, and `mp_raise_ValueError` → Python `ValueError` (which exercises the
`setjmp`/`longjmp` SjLj path). A clean download of the bundle from the CDN
(clang reused from `clang-xtensa-v1`) rebuilds `fastcode` byte-for-byte the same
and runs.

## Versioning

The path is **immutable**: `mpy-preview-v1/` bytes never change once
`runtimeValidated` is flipped. Any change that can affect output — a new clang
or wasm-ld, an emscripten bump, a shim edit, a header-set change — is a **new
bundle** `mpy-preview-v2/`, and the editor's `PREVIEW_TOOLCHAIN_ID` /`BASE`
constant in `web/src/preview-worker.js` is bumped to match. `MANIFEST.json`
ships with **`runtimeValidated: false`**; the same kill-switch pattern as the
badge toolchain — the editor treats the bundle as unavailable until in-browser
QA flips it to `true`.

## Un-shimmable / divergent natmod APIs (reject before preview)

The mpshim covers the numeric/string/bytes/buffer/list/tuple/exception surface
the badge demos use. Modules that use anything below cannot preview faithfully;
the editor should surface "preview unavailable for this module" rather than a
raw clang error.

**Not provided → hard compile error (safe: no silent wrong answer):**

- `dict` / `set`: `mp_obj_new_dict`, `mp_obj_dict_store`, `mp_type_dict`,
  `mp_type_set`.
- Calling back into Python from C: `mp_load_method`, `mp_call_function_n_kw`,
  `mp_load_attr`/`mp_store_attr` on arbitrary objects.
- Custom types: `mp_obj_new_type`, a real `mp_obj_type_t` with methods/locals
  (the shim's `mp_obj_type_t` is a name-only stub used to tag fake list/tuple).
- Type introspection: `mp_obj_is_type`, `mp_obj_is_str`, `mp_obj_is_int`,
  `mp_obj_len`, `mp_obj_subscr`, `mp_obj_get_array_fixed_n`.
- Exceptions as objects / raising with args: `mp_obj_new_exception*`,
  `mp_raise_msg_varg`, `nlr_push`/`nlr_pop` (only `mp_raise_ValueError`,
  `mp_raise_TypeError`, `mp_raise_msg`, `mp_raise_NotImplementedError`,
  `mp_raise_OSError`, `nlr_raise(obj)` are shimmed).
- Bignum beyond the 32-bit machine word.

**Provided but divergent → flag (silent semantic differences):**

- **Keyword arguments are ignored.** The `PyCFunction` trampoline drops
  `kwargs`; `mp_arg_parse_all` is not implemented. `METH_KEYWORDS`-shaped natmods
  run but see no keywords.
- **`mp_obj_new_bytearray_by_ref` copies** (CPython has no zero-copy bytearray).
  Observably identical unless the C keeps the pointer and mutates it expecting
  the Python object to alias the same memory.
- **Buffer nesting ≤ 64** simultaneously held buffers (`MPSHIM_MAX_BUFS`).
- **`m_free`/`m_del` are no-ops** and `mpshim_malloc` never frees — intentional
  (a preview compile is short-lived); a leak-sensitive module still runs
  correctly.
- **`mp_printf` goes to stdout only** (no MicroPython print stream routing).

These are derived from `shim/py/dynruntime.h` (what is declared) and
`shim/mpshim_runtime.c` (the divergence comments); keep this list in sync if the
shim grows.
