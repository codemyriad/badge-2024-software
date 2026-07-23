# QEMU validation: dynamic native .mpy modules on Tildagon (ESP32-S3) firmware

Date: 2026-07-23
Harness dir: `/tmp/claude-1000/-home-silvio-dev-badge-2024-software/6e90a876-226d-4727-a773-dfacf5bafa13/scratchpad/qemu-harness`

## Objective

No physical badge is available. Prove in emulation that the EMF Tildagon badge
firmware (MicroPython v1.28.0 fork, ESP32-S3, mpy format 6.3, arch `xtensawin`)
can import and execute a MicroPython **dynamic native `.mpy` module**, plus
robustness cases (two modules, re-import, malformed file, exception
propagation, soft reset).

## What booted (firmware provenance)

**All verdicts below ran on the Tildagon fork firmware** - NOT a generic S3
build. Specifically:

- Repo: badge-2024-software worktree `editor-c-modules`, HEAD `fe4f597`
  (visible in the boot log as `App version: fe4f597`).
- `scripts/firstTime.sh` applied `patches/` to the micropython submodule
  (v1.28.0, `e0e9fbb17`) exactly as the stock build does.
- Built with `espressif/idf:v5.5.1` docker image: `make -C mpy-cross`, board
  symlink, `make BOARD=tildagon USER_C_MODULES=<repo>/drivers/micropython.cmake`
  - the same steps as `scripts/build.sh` (see `build-firmware.sh`; the only
  difference is mount layout, because this checkout is a git worktree).
- Flash layout identical to `scripts/merge-firmwares.sh`:
  bootloader @0x0, partition table @0x8000, otadata @0xd000, app @0x10000,
  and the `vfs` partition (0x4f0000 + 0x310000) filled with a FAT image.
- Full badge OS boots in QEMU: scheduler, launcher, pattern display,
  "entering 2024" frontboard path, Wi-Fi driver init - then the harness
  breaks into the standard MicroPython REPL over UART0 with Ctrl-C.

## Emulator

- Espressif QEMU `esp_develop_9.2.2_20260417` (`qemu-system-xtensa`),
  machine `esp32s3`, run inside the `espressif/idf:v5.5.1` container.
- `-m 8M` gives 8MB of emulated **quad** PSRAM: boot log shows
  `esp_psram: Found 8MB PSRAM device` and `SPI SRAM memory test OK`, matching
  the badge's `CONFIG_SPIRAM_MODE_QUAD`.
  (The IDF-pinned QEMU `esp_develop_9.0.0_20240606` has NO esp32s3 PSRAM
  emulation - boot aborts with `quad_psram: PSRAM chip is not connected`.
  9.2.2 is the first release train with `esp32s3_machine_init_psram`.)
- Console: **UART0** (`-serial`), which is the firmware's primary console
  (`CONFIG_ESP_CONSOLE_UART_DEFAULT=y`, UART_NUM=0). No USB-Serial-JTAG
  workaround was needed.
- Serial driven programmatically over a TCP chardev by `drive_qemu.py`
  (stdlib-only expect loop, raw-REPL protocol; no manual interaction).

## Deviations from stock badge configuration (all QEMU accommodations)

1. **Flash I/O mode QIO -> DIO** (rebuild via `build-firmware.sh dio`).
   Stock `tildagon/sdkconfig.board` sets `CONFIG_ESPTOOLPY_FLASHMODE_QIO`.
   QEMU's SPI-flash model does not implement the QE bit; with QIO the app
   aborts in `esp_flash_init_default_chip()` (`assert failed`, backtrace into
   `startup_funcs.c:118`; evidence: `serial-qio-abort.log`). ESP-IDF's QEMU
   documentation likewise requires DIO/DOUT images. This changes only the
   flash bus mode; the .mpy loader, memory protection, heap and console
   config are untouched.
2. **eFuse image with `BLK_VERSION_MAJOR=1`** (`qemu_efuse.bin`, generated in
   `run-qemu.sh`). With a blank eFuse, ESP-IDF's constructor-time ADC
   calibration falls back to hardware self-calibration and busy-polls
   `SENS.sar_meas2_ctrl2.meas2_done_sar` forever (GDB backtrace:
   `adc_hal_self_calibration` <- `adc_calc_hw_calibration_code` <-
   `do_global_ctors`; QEMU does not emulate the ADC). Burning the "ADC calib
   V1" block-version eFuse makes IDF read (zero) calibration constants from
   eFuse instead - the documented behaviour on real, factory-calibrated
   chips. Firmware binary is unchanged; chip-revision bytes match ESP-IDF's
   own reference QEMU eFuse image for esp32s3.
3. **Filesystem seeded as FAT.** On a real badge the (empty) `vfs` partition
   is formatted by `inisetup.py` on first boot as littlefs2; the mount in
   `_boot.py` (`vfs.mount(bdev, "/")`) autodetects, and both VfsLfs2 and
   VfsFat are enabled in the firmware (`MICROPY_VFS_FAT=1`,
   `MICROPY_VFS_LFS2=1`). The harness pre-seeds a plain-FAT image (IDF
   `fatfsgen.py`, sector size 4096 to match `esp32.Partition`'s block size,
   LFN enabled, NO wear-levelling layer - MicroPython's oofatfs runs directly
   on the partition) so test files are present at first boot. The T1
   `os.listdir` evidence proves the firmware's own VFS accepted and mounted
   the image (no "Performing initial setup" fallback in transcripts).

None of these touch the code path under test:
`import fastcode` -> mpy reader -> `mp_native_relocate` ->
`MP_PLAT_COMMIT_EXEC` = `esp_native_code_commit()`
(`heap_caps_malloc(MALLOC_CAP_EXEC)`, `ports/esp32/main.c:297-319`).

## Test modules

- `fastcode.mpy` - `add(a, b)`; built earlier from
  `scratchpad/natmod-test/` (header `M 06 2b` = mpy 6.3, arch 10 xtensawin).
- `fastcode2.mpy` - `mul(a, b)`; built by this harness in
  `scratchpad/natmod-test2/` with the same recipe
  (`espressif/idf:v5.5.1` + `dynruntime.mk`, `ARCH=xtensawin`).
- `fastbad.mpy` - `fastcode.mpy` truncated to 50 bytes (malformed-input case).
- FAT layout: `fastcode.mpy`, `fastcode2.mpy`, `fastbad.mpy` at `/`;
  `/apps/fastcodetest/app.py` (imports fastcode, prints result) and a second
  copy of `fastcode.mpy` inside the app dir.

## Verdicts

Recorded run: `harness-final.log` (phase 1: `transcript-final.log`,
phase 2: `transcript-final-truncated.log`). Every verdict ran on the
**Tildagon fork firmware** (BOARD=tildagon, HEAD fe4f597, DIO QEMU variant).
The generic-S3 fallback was never needed.

| Test | What it proves | Verdict | Evidence |
|------|----------------|---------|----------|
| T0-boot-to-repl | Badge OS boots in QEMU; Ctrl-C breaks `scheduler.run_forever()` into the MicroPython REPL on UART0 | PASS | transcript-final.log (KeyboardInterrupt traceback out of main.py, then banner) |
| T0b-platform | REPL is the Tildagon build: `_machine='Tildagon with ESP32S3'`, v1.28.0, `_mpy=11014` | PASS | harness-final.log |
| T1-vfs-files | Firmware's own VFS mounted the seeded FAT vfs partition; all test files visible | PASS | `ROOT ['apps','fastbad.mpy','fastbada.mpy','fastbadh.mpy','fastcode.mpy','fastcode2.mpy']` |
| **T2-import-natmod-root** | **`import fastcode` (dynamic native .mpy 6.3 / xtensawin) loads, relocates, executes: `add(20,22)` -> 42** | **PASS** | `T2 42` |
| T3-app-package-import | Launcher-style `import apps.fastcodetest.app` runs app.py, which itself imports the natmod | PASS | `fastcode add: 42` |
| T3b-natmod-from-appdir | Natmod copy inside `/apps/fastcodetest` loads via sys.path (app-package layout) | PASS | `T3B 42` |
| T4-two-natmods | Second native module (`fastcode2.mul`) in the same session | PASS | `T4 42` |
| T5-reimport | `del sys.modules['fastcode']` + re-import: repeated native load/relocate cycle | PASS | `T5 42` |
| T6a-bad-version-mpy | Corrupt header (version byte): clean `ValueError: incompatible .mpy file`, VM alive | PASS | `T6A ValueError ... T6AALIVE 42` |
| T6b-wrong-arch-mpy | Native .mpy for wrong arch (armv6m id): clean `ValueError: incompatible .mpy arch`, VM alive | PASS | `T6B ValueError ... T6BALIVE 42` |
| T7-exception-propagation | `fastcode.add(1,'x')`: TypeError raised inside native code propagates as a normal Python exception; module still works after | PASS | `T7 TypeError can't convert str to int; T7ALIVE 42` |
| T8-soft-reset-reimport | Soft reset (Ctrl-D), fresh heap/sys.modules, FS re-mounted, natmod imports again | PASS | `T8 42` |
| T9-truncated-mpy (fresh boot) | .mpy truncated mid-file (50 bytes) | FINDING (expected upstream behaviour, not a regression) | see below + `evidence-truncated-mpy-hang-gdb.txt`, `transcript-final-truncated.log` |

Phase 1: **12/12 PASS**. Phase 2: hang reproduced and documented as FINDING.

### T9 finding: truncated .mpy hangs the interpreter task

A .mpy file truncated *after* its (valid) header hangs `import` in an
uninterruptible C loop: `py/persistentcode.c` `read_uint()` reads varints
with `byte b = reader->readbyte(...)`; at EOF `mp_reader_vfs_readbyte()`
returns `MP_READER_EOF` (`(mp_uint_t)-1`), the cast to `byte` yields 0xFF,
whose 0x80 continuation bit keeps the loop spinning forever. Ctrl-C cannot
break it (the VM interrupt flag is only checked by the bytecode loop). GDB
backtrace in `evidence-truncated-mpy-hang-gdb.txt`. This is stock upstream
MicroPython v1.28.0 behaviour (badge patches do not touch these files);
upstream treats .mpy content as trusted input, and header-level corruption
*is* rejected cleanly (T6a/T6b). Practical implication: the badge should
verify integrity (size/hash) of downloaded `.mpy` files before importing, or
carry a small EOF-check patch in the loader.

## Evidence files (this directory)

- `run-qemu.sh` - one-command reproducible harness (phase 1 battery + phase 2
  truncated-.mpy scenario in a fresh boot)
- `build-firmware.sh` - firmware build (stock build, then `dio` QEMU variant)
- `make-flash.sh` - FAT + 8MiB flash image assembly
- `drive_qemu.py` - programmatic serial driver + test battery (raw-REPL protocol)
- `debug_t6.py` - reproducer for the truncated-.mpy hang incl. GDB attach
- `harness-final.log` - PASS/FAIL/FINDING summary lines of the recorded run
- `transcript-final.log`, `transcript-final-truncated.log` - raw UART0
  transcripts (with `[HARNESS->]` send markers); `transcript-attempt1.log` and
  `transcript-t6debug.log` are earlier exploratory runs
- `build-tildagon.log`, `build-tildagon-dio.log` - firmware build logs
- `evidence-qio-abort.txt` - QIO abort evidence + addr2line (deviation 1)
- `evidence-adc-hang-gdb.txt`, `serial-adc-hang.log` - blank-eFuse ADC
  self-calibration hang, GDB backtrace (deviation 2)
- `serial-psram-missing-9.0.0.log` - QEMU 9.0.0 has no esp32s3 PSRAM
  emulation (why QEMU 9.2.2 is used)
- `evidence-truncated-mpy-hang-gdb.txt` - T9 finding, GDB backtrace + root cause
- `fatroot/` - files placed on the vfs FAT partition
- `qemu_efuse.bin` - crafted eFuse image (regenerated by run-qemu.sh if absent)
- `qemu-9.2.2/` - Espressif QEMU esp_develop_9.2.2_20260417 (from
  https://github.com/espressif/qemu/releases/download/esp-develop-9.2.2-20260417/qemu-xtensa-softmmu-esp_develop_9.2.2_20260417-x86_64-linux-gnu.tar.xz)
- `espressif-tools/` - IDF-pinned QEMU 9.0.0 (kept only as evidence of the
  PSRAM gap; not used by the harness)
