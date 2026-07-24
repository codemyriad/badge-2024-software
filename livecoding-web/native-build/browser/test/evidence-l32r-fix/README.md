# Evidence: esp-clang natmod l32r-slot crash and fix (2026-07-24)

## Symptom

Natmods built by the clang pipeline crashed/rebooted the ESP32-S3 Tildagon
firmware at `import`; the byte-identical gcc build of the same module worked.

## Root cause

`R_XTENSA_SLOT0_OP` is a RELA relocation: the addend lives in the RELA
entry, and the 16-bit immediate slot of the relocated `l32r` instruction is
meaningless.  GCC always writes `0x0000` into that slot; LLVM MC leaves
whatever its layout pass last produced (usually `0xFFFF`, sometimes
`0x0000` — verified garbage across all 8 test modules and all 148 + 371
members of esp-clang's `libclang_rt.builtins.a` / `libm.a`).

Stock `mpy_ld.py` (v1.28.0, `do_relocation_text` / `xtensa_l32r`) *adds*
the pre-existing slot value into its computed relocation:

    l32r_imm16 = (l32r_imm16 + reloc >> 2) & 0xFFFF

With gcc's zero slot that yields the correct negative PC-relative word
offset into the GOT/LIT pool at the start of fun_data.  With clang's
`0xFFFF` slot every l32r ends up ~64 KiB past the pool, so `mpy_init`'s
very first literal load fetches garbage instead of the `mp_fun_table`
pointer and the following `callx8` jumps to a wild address ->
InstrFetchProhibited panic -> watchdog reboot (observed in QEMU as badge
boot messages immediately after the import was sent).

The entry trampoline was NOT the problem: in both gcc and clang .mpy
files the leading J instruction correctly targets `mpy_init` (including
jumping over the 4-byte `.space` padding the old pipeline injected).

## Fix

`../../mpy_ld_esp_clang.patch` (applied to the mpy_ld.py copy shipped in
the browser bundle's mp-natmod.tar.gz):

- hunk 2: compute the l32r imm16 purely from the relocation
  (`(reloc >> 2) & 0xFFFF`), ignoring the garbage slot.  Bit-identical to
  upstream for gcc objects (slot always 0 — verified across all gcc
  reference objects; relinking the gcc fastcode.o with the patched
  mpy_ld reproduces the QEMU-validated gcc .mpy byte-for-byte).  Also
  fixes the clang-built archive members, which no per-object
  postprocessing step ever touches.
- hunk 1: mask the entry-trampoline J offset to its 18-bit field so the
  pre-layout length probe accepts `mpy_init` at `.text+0`; the
  `__asm__(".space 4");` source padding is therefore no longer needed.

## Files

| file | what |
|---|---|
| `fastcode-gcc.disasm.txt` | gcc control fun_data (xtensa-esp32-elf-objdump -D -b binary): l32r targets 0x4/0x8/0xc = GOT |
| `fastcode-clang-broken.disasm.txt` | old clang artifact: `l32r a6, 0xfffd0004` etc. — targets ~192 KiB outside the 99-byte module |
| `fastcode-clang-fixed.disasm.txt` | fixed pipeline (no padding, patched mpy_ld): `l32r a6, 0x4` etc. |
| `fastcode-clang-fixed-padded.disasm.txt` | padded source + patched mpy_ld (what the deployed worker produces until the padding line is removed): also correct |
| `*.fun.bin` | raw fun_data blobs the disassemblies were made from |
| `cmp-padded-fixed-vs-broken.txt` | the padded fixed .mpy differs from the broken artifact in exactly 4 bytes: the high byte of each l32r imm16 (0x3F -> 0xFF) |
| `audit-broken.txt`, `audit-fixed.txt` | audit_l32r.py static check: broken FAILs (4/4 l32r out of pool), gcc control + fixed fastcode/features1 (+padded variants) + framebuf (87 l32r) + testrt (73 l32r, pulls compiler-rt archive members) all PASS |
| `qemu-harness-clangfix-padded.log` | full T0–T9 battery, padded fixed artifacts: 14/14 PASS (+T9 FINDING = known upstream truncated-mpy hang, unrelated) |
| `qemu-harness-clangfix-final.log` | full battery, unpadded fixed artifacts (fastcode in / and /apps/fastcodetest/, features1 with rodata/bss/exceptions): 14/14 PASS |

QEMU runs used the Tildagon fork firmware (BOARD=tildagon, HEAD fe4f597,
ESP32-S3 + 8MB quad PSRAM emulation); see the qemu-harness RESULTS.md in
the scratch area for the harness description.  Key transcript lines:

    T2 42                                       (fastcode.add(20,22) via clang natmod)
    initialising module self=3c24e2f0           (features1 mpy_init runs)
    T2C 42 55 42 HELLO_MICROPYTHON              (add, fibonacci->rodata table, const, qstr)
    T2C2 123 [0, 123, 0, 0] b'\x00\x10\x00 '    (BSS via relocated rodata pointer tables)
    T2D ValueError can't compute negative Fibonacci number
