# Browser Xtensa toolchain bundle (`clang-xtensa-v1`)

Everything the web editor needs to compile Tildagon native C modules
(`.mpy`, arch `xtensawin`) entirely client-side: esp-clang built to
WebAssembly plus the pure-Python natmod link pipeline (mpy_ld / mpy-tool
under Pyodide). This directory holds the pieces that live in this repo —
`postprocess_natmod.py` and `mpy_ld_esp_clang.patch` — plus their
byte-identity/correctness proofs and the instructions to (re)assemble and
publish the hosted bundle.

## Hosted bundle

Base URL (BunnyCDN, public):

    https://protogon.codemyriad.io/toolchains/clang-xtensa-v1/

| file | what | bytes | sha256 |
|---|---|---:|---|
| `MANIFEST.json` | version + per-file `{bytes, sha256}` index | 863 | (self) |
| `clang.mjs` | Emscripten ES6 glue, `createClang()` factory | 73,341 | `f83985d4024e250948ff0a6e47eb7566838a65691015a0da27a3f86b87d9fa86` |
| `clang.wasm.gz` | esp-clang 19.1.2 (Xtensa + WebAssembly backends), gzip -9; decompress with `DecompressionStream("gzip")` | 14,462,494 | `2a91eede4634c718388f6b80f2dc57a050ef28ec92dcec07ef0e2e7b1b0ebc47` |
| `toolchain-data.tar.gz` | `cc1-args.json` (frozen `-cc1` argv templates), `include/clang` (builtin headers → resource dir), `include/newlib` (sysroot headers, esp32 == esp32s3), `include/wasm32-shim`, `lib/esp32*/libclang_rt.builtins.a` + `libm.a`, sha256 `MANIFEST` inside | 806,197 | `df70fe6411b5338271114f7ebc3f7098e981d5448412aaf3129a0668fc212bf0` |
| `mp-natmod.tar.gz` | `mp/py/*.h` (all of micropython v1.28.0 `py/`), `mp/py/makeqstrdata.py`, `mp/tools/{mpy_ld.py, mpy-tool.py, ar_util.py, makeqstrdata.py, postprocess_natmod.py}`, sha256 `MANIFEST` inside. **mpy_ld.py carries `mpy_ld_esp_clang.patch`** (see "The l32r-slot crash" below) — re-uploaded in place 2026-07-24; the previous tar (sha256 `169549fa…`) linked natmods that crash the badge at import | 163,078 | `674d4fd26676d166dbbba86d1b5502d67e29534592a83fd401d5db3af3fb5261` |
| `pyelftools.whl` | pyelftools 0.32 (pure-python; version pinned to the IDF v5.5.1 image) | 188,525 | `013df952a006db5e138b1edf6d8a68ecc50630adbd0d83a2d41e7f846163d738` |
| `ar.whl` | ar 1.0.1 (pure-python; `ar_util.py` needs it to link the `.a` runtime archives) | 12,463 | `ee6b676acbe1c31b28e108361f23e44432324dafc87a782e9286896bf77dec8e` |

Toolchain provenance: espressif/llvm-project tag `esp-19.1.2_20250312`,
built with emscripten 5.0.3 (see the clang.wasm BUILD notes; the wasm
objects were proven byte-identical to native esp-clang output except
`.comment`).

### The in-browser pipeline

```
mpy_ld.py --arch xtensawin --preprocess     → MOD.config.h      (pure python)
clang.wasm (cc1-args.json esp32/esp32s3)    → MOD.o
postprocess_natmod.py MOD.o                                     (this repo, see below)
mpy_ld.py --arch xtensawin --qstrs MOD.config.h                 (patched: mpy_ld_esp_clang.patch)
    -l lib/<cpu>/libclang_rt.builtins.a -l lib/<cpu>/libm.a
                                            → MOD.native.mpy
mpy-tool.py --merge                         → MOD.mpy
```

The historical `inject '__asm__(".space 4");' as line 1` step (worked
around stock mpy_ld crashing when `mpy_init` sits at `.text+0`) is **no
longer needed**: patch hunk 1 fixes the crash in mpy_ld itself.  The
worker may keep injecting it — padded input through the patched mpy_ld is
QEMU-proven too (`test/evidence-l32r-fix/`) — but it should be removed
from clang-worker.js so browser output matches the host pipeline
byte-for-byte again.

Run the Python stages with `PYTHONHASHSEED=0`: mpy_ld orders needed
archive members via set iteration, so any module that pulls archive
members (64-bit division, soft-double, libm) is hash-seed
nondeterministic otherwise.

## The l32r-slot crash and mpy_ld_esp_clang.patch

The original clang pipeline passed every *static* check (mpy_ld accepted
the objects, disassembly showed clean windowed-ABI code) but its `.mpy`
output **crashed and rebooted the badge at `import`** — root-caused and
fixed 2026-07-24, full evidence in `test/evidence-l32r-fix/`:

- `R_XTENSA_SLOT0_OP` is a RELA relocation: the addend lives in the RELA
  entry, and the 16-bit immediate slot of the `l32r` instruction it
  covers is meaningless.  **GCC always writes `0x0000` into the slot;
  LLVM MC leaves layout garbage (usually `0xFFFF`)** — verified across
  all 8 test modules and every member of esp-clang's
  `libclang_rt.builtins.a`/`libm.a`.
- Stock `mpy_ld.py` *adds* the slot value into its computed relocation
  (`(slot + reloc) >> 2`), which is only correct for gcc's zeroed slots.
  With clang's garbage every l32r resolved ~64 KiB past the module's
  GOT/LIT pool (`l32r a6, 0xfffd0004` in a 99-byte module), so
  `mpy_init`'s first literal load fetched garbage instead of the
  `mp_fun_table` pointer and the first `callx8` jumped wild →
  InstrFetchProhibited → watchdog reboot.
- **Fix**: `mpy_ld_esp_clang.patch` hunk 2 computes the imm16 purely from
  the relocation (`(reloc >> 2) & 0xFFFF`).  Provably bit-identical for
  gcc objects (slot 0 + floor-shift), and it also fixes the clang-built
  runtime **archive members**, which per-object postprocessing never
  touches — that is why the fix lives in mpy_ld, not in
  postprocess_natmod.py.  Hunk 1 additionally fixes stock mpy_ld's
  trampoline-probe crash when `mpy_init` is the first function
  (`st_value` 0, the normal clang layout), removing the need for the
  `.space 4` padding injection.

The patch must be **re-applied to mpy_ld.py whenever the micropython pin
moves** (test/test_postprocess.py fails loudly if it stops applying).
Never ship an unpatched mpy_ld.py in the bundle: it reproduces the
import crash for any natmod, and silently for any module that links
archive members (floats, 64-bit division).

## postprocess_natmod.py vs the objcopy pipeline

The proven host pipeline needed two object fixups between clang and
mpy_ld:

1. `llvm-objcopy --rename-section .rodata=.data.rel.ro` — esp-clang can't
   do `-fpic`, so const data with relocations lands in `.rodata`, whose
   relocations stock mpy_ld refuses (global-symbol `R_XTENSA_32` is only
   handled on the `.data.rel.ro` path).
2. `fix_literal_addends.py` — clang encodes section-relative literal
   targets as RELA addends; mpy_ld (like gcc's output) wants the offset
   in the literal data word and addend 0.

`postprocess_natmod.py` replaces both with one pure-Python in-place pass
(stdlib + pyelftools; no subprocesses, no mmap — Pyodide-safe):

- renames sections named exactly `.rodata`/`.rela.rodata` to
  `.data.rel.ro`/`.rela.data.rel.ro`. If the new names don't fit in the
  section-header string table it relocates the table to EOF and grows it
  (updating `sh_name`/`sh_offset`/`sh_size`); appending
  `.rela.data.rel.ro\0` also provides `.data.rel.ro` as a suffix, so the
  table grows by at most 18 bytes.
- folds non-zero RELA addends of STT_SECTION relocations against
  `.literal*` sections into the literal data words and zeroes them.

The resulting object is not byte-identical to llvm-objcopy's (objcopy
rewrites the whole file; we append) — but mpy_ld reads objects
structurally, and the **final `.mpy` files are byte-identical**, which is
what `test/test_postprocess.py` proves (building with the patched mpy_ld,
no padding injection).  It also runs `test/audit_l32r.py` on every built
`.mpy` (each l32r must resolve into the GOT/LIT pool — the check that
catches the l32r-slot crash statically) and proves determinism by
building fastcode twice:

| module | proof |
|---|---|
| fastcode | identical to the objcopy-pipeline `.mpy` AND the QEMU-validated `fastcode-clang.mpy` (156 B, sha256 `57ee2d05…`); built twice → identical |
| features1 | identical (9 literal-addend fixups; 828-byte `.mpy`, QEMU-validated incl. rodata/BSS/exceptions) |
| framebuf | identical (41 literal-addend fixups, 7,172-byte `.mpy`, 87 l32r audited) |

The test needs the `clang-xtensa` scratch toolchain (native esp-clang +
reference artifacts) and skips cleanly without it:

```sh
CLANG_XTENSA_SCRATCH=/path/to/clang-xtensa python3 -m pytest test/  # or unittest
```

Built artifacts + `PROOF.txt` land in `test/out/` (gitignored).

## Local dev serving

`web/serve.py` proxies `GET /toolchains/...` to the production host with
a forever disk cache in `web/.cache/toolchains/` — the editor fetches the
bundle same-origin (COOP/COEP intact) without 15 MB living in `dist/`.
Paths are restricted to `[A-Za-z0-9._/-]`, no `.`/`..`/empty segments,
and must resolve under the cache root. In production the files are
same-origin anyway (`protogon.codemyriad.io/toolchains/...`).

## Versioning policy

**The `clang-xtensa-v1` path is immutable.** Never overwrite a published
file: browsers and the serve.py disk cache assume the content behind
these URLs never changes. Shipping a new toolchain (new esp-clang tag,
new emscripten, changed headers, changed pipeline scripts) means:

1. assemble a fresh staging dir (below) with `version: "clang-xtensa-v2"`,
2. `rclone copy staging/ protogon:protogon/toolchains/clang-xtensa-v2/`,
3. bump the toolchain-base-URL constant in the editor source
   (web/src — owned by the editor build) so deploys flip atomically,
4. leave `-v1` in place for older deployed editors.

The one exception: adding a *new* file name to an existing version is
safe (old editors never request it) — but update `MANIFEST.json` last.

One deliberate violation on record: `mp-natmod.tar.gz` + `MANIFEST.json`
were overwritten in place on 2026-07-24 to ship `mpy_ld_esp_clang.patch`
— the previous tar produced natmods that crash the badge at import, so
immutability protected nothing worth keeping.  BunnyCDN caches for 30
days; after overwriting, purge the exact URLs
(`POST https://api.bunny.net/purge?url=…` with the pull-zone AccessKey,
pull zone 6123168) and re-download to verify the new sha256.

## Re-assembly + upload

Inputs: `clang-wasm-out/` (the clang.wasm build output: `clang.mjs`,
`clang.wasm`, `cc1-args.json`, `include/`, `lib/`), this repo's
`micropython/` checkout (v1.28.0) and this directory.

```sh
CW=/path/to/clang-wasm-out            # clang.wasm build output
MPY=/path/to/worktree/micropython     # v1.28.0
BROWSER=/path/to/livecoding-web/native-build/browser
STAGE=$(mktemp -d)/staging; WORK=$(mktemp -d); mkdir -p "$STAGE"

# 1. compiler
cp "$CW/clang.mjs" "$STAGE/clang.mjs"
gzip -9 -n -c "$CW/clang.wasm" > "$STAGE/clang.wasm.gz"

# 2. toolchain-data.tar.gz (cc1 templates + headers + link archives)
mkdir -p "$WORK/td"; cp "$CW/cc1-args.json" "$WORK/td/"
cp -r "$CW/include" "$WORK/td/include"; cp -r "$CW/lib" "$WORK/td/lib"
(cd "$WORK/td" && find . -type f ! -name MANIFEST | sort | sed 's|^\./||' \
  | xargs sha256sum > MANIFEST)
tar -C "$WORK/td" --sort=name --owner=0 --group=0 --numeric-owner \
    --mtime='2026-07-23 00:00:00 UTC' -czf "$STAGE/toolchain-data.tar.gz" .

# 3. mp-natmod.tar.gz (headers + pure-python pipeline)
mkdir -p "$WORK/mn/mp/py" "$WORK/mn/mp/tools"
cp "$MPY"/py/*.h "$MPY/py/makeqstrdata.py" "$WORK/mn/mp/py/"
cp "$MPY"/tools/{mpy_ld.py,mpy-tool.py,ar_util.py} "$WORK/mn/mp/tools/"
patch "$WORK/mn/mp/tools/mpy_ld.py" "$BROWSER/mpy_ld_esp_clang.patch"  # REQUIRED, see above
cp "$MPY/py/makeqstrdata.py" "$WORK/mn/mp/tools/makeqstrdata.py"
cp "$BROWSER/postprocess_natmod.py" "$WORK/mn/mp/tools/"
(cd "$WORK/mn" && find . -type f ! -name MANIFEST | sort | sed 's|^\./||' \
  | xargs sha256sum > MANIFEST)
tar -C "$WORK/mn" --sort=name --owner=0 --group=0 --numeric-owner \
    --mtime='2026-07-24 00:00:00 UTC' -czf "$STAGE/mp-natmod.tar.gz" .

# 4. wheels (pure-python, pinned)
pip download pyelftools==0.32 --no-deps -d "$WORK/whl"
pip download ar==1.0.1 --no-deps -d "$WORK/whl"
cp "$WORK"/whl/pyelftools-0.32-*.whl "$STAGE/pyelftools.whl"
cp "$WORK"/whl/ar-1.0.1-*.whl "$STAGE/ar.whl"

# 5. MANIFEST.json — bump both version strings for a new release!
python3 - "$STAGE" <<'EOF'
import hashlib, json, os, sys
stage = sys.argv[1]
files = {n: {"bytes": os.path.getsize(os.path.join(stage, n)),
             "sha256": hashlib.sha256(open(os.path.join(stage, n), "rb").read()).hexdigest()}
         for n in sorted(os.listdir(stage)) if n != "MANIFEST.json"}
json.dump({"version": "clang-xtensa-v1", "clang": "esp-19.1.2_20250312",
           "emscripten": "5.0.3", "files": files},
          open(os.path.join(stage, "MANIFEST.json"), "w"), indent=1)
EOF

# 6. upload + verify (versioned path: -v2, -v3, ... for new releases)
rclone copy "$STAGE/" protogon:protogon/toolchains/clang-xtensa-v1/ -v
rclone check "$STAGE/" protogon:protogon/toolchains/clang-xtensa-v1/
curl -I -H 'Cache-Control: no-cache' \
  https://protogon.codemyriad.io/toolchains/clang-xtensa-v1/MANIFEST.json
```

The CDN may serve stale 404s for a few minutes after the first upload of
a new path — retry with `Cache-Control: no-cache`.

Before uploading, verify the packed set is self-sufficient: extract
`mp-natmod.tar.gz` + `toolchain-data.tar.gz` into a scratch dir, put
`pyelftools.whl` + `ar.whl` (and nothing else) on `PYTHONPATH`, and run
the full pipeline above on fastcode — the `.mpy` must match the
reference. (That check is exactly what caught the `ar.whl` dependency:
`ar_util.py` imports the `ar` package lazily, only when `-l` archives are
linked.)
