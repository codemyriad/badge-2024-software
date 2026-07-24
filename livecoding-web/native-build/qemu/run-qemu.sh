#!/bin/bash
# One-command QEMU validation harness for dynamic native .mpy modules on the
# EMF Tildagon badge firmware (ESP32-S3).
#
# Prerequisites (see RESULTS.md for how each was produced):
#   - Tildagon firmware built:   ./build-firmware.sh dio
#     (BOARD=tildagon, USER_C_MODULES, QIO->DIO flip for QEMU)
#   - Espressif QEMU unpacked:   ./qemu-9.2.2/qemu/bin/qemu-system-xtensa
#     (esp_develop_9.2.2_20260417 - first release with ESP32-S3 quad-PSRAM
#      emulation, required by the Tildagon's CONFIG_SPIRAM_MODE_QUAD)
#   - Test natmods present in fatroot/ (fastcode.mpy, fastcode2.mpy,
#     truncated fastbad.mpy, apps/fastcodetest/{app.py,fastcode.mpy})
#   - qemu_efuse.bin: crafted by this script if missing (BLK_VERSION_MAJOR=1
#     so ESP-IDF ADC init takes the eFuse path instead of busy-polling an
#     unemulated ADC "done" bit forever).
#
# What it does:
#   1. Regenerates the FAT image + 8MiB flash image (make-flash.sh)
#   2. Boots a scratch copy in Espressif QEMU (esp32s3 machine, 8M PSRAM)
#      inside the espressif/idf:v5.5.1 container
#   3. Drives the UART0 REPL programmatically (drive_qemu.py) through the
#      full T0..T8 natmod test battery
#   4. Saves the raw serial transcript and greps for PASS
set -e -o pipefail

HARNESS="$(cd "$(dirname "$0")" && pwd)"
RUN_TAG="${1:-run}"

# eFuse image (see header). Offset 38: chip rev v0.3 (same as ESP-IDF's own
# reference QEMU eFuse image); offset 64 bit0: BLOCK2 BLK_VERSION_MAJOR=1.
if [ ! -f "$HARNESS/qemu_efuse.bin" ]; then
  python3 - "$HARNESS/qemu_efuse.bin" <<'EOF'
import sys
img = bytearray(1024)
img[38] = 0x0c
img[64] |= 0x01
open(sys.argv[1], "wb").write(bytes(img))
EOF
fi

"$HARNESS/make-flash.sh"
cp "$HARNESS/flash-tildagon.bin" "$HARNESS/flash-run.bin"

# Phase 1: full battery (T0..T8) in one boot
docker run --rm \
  -v "$HARNESS":/scratch \
  -u "$(id -u):$(id -g)" \
  -e HOME=/tmp \
  -e TRANSCRIPT="/scratch/transcript-$RUN_TAG.log" \
  --entrypoint bash \
  espressif/idf:v5.5.1 \
  -c "python3 /scratch/drive_qemu.py" | tee "$HARNESS/harness-$RUN_TAG.log"

# Phase 2: truncated-.mpy scenario (T9) in a FRESH boot - upstream MicroPython
# hangs the interpreter task on this input, so it must not share a boot with
# the other tests. Reproducing the hang is recorded as a FINDING, not a FAIL.
cp "$HARNESS/flash-tildagon.bin" "$HARNESS/flash-run.bin"
docker run --rm \
  -v "$HARNESS":/scratch \
  -u "$(id -u):$(id -g)" \
  -e HOME=/tmp \
  -e MODE=truncated \
  -e TRANSCRIPT="/scratch/transcript-$RUN_TAG-truncated.log" \
  --entrypoint bash \
  espressif/idf:v5.5.1 \
  -c "python3 /scratch/drive_qemu.py" | tee -a "$HARNESS/harness-$RUN_TAG.log"

echo
if grep -q " FAIL " "$HARNESS/harness-$RUN_TAG.log"; then
  echo "RESULT: FAIL (see $HARNESS/harness-$RUN_TAG.log and transcript-$RUN_TAG*.log)"
  exit 1
fi
echo "RESULT: ALL PASS (findings, if any, are marked FINDING; transcripts: $HARNESS/transcript-$RUN_TAG*.log)"
