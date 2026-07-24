#!/bin/bash
# Build an 8MiB QEMU flash image for the Tildagon firmware:
#   0x000000 bootloader.bin
#   0x008000 partition-table.bin
#   0x00d000 ota_data_initial.bin
#   0x010000 micropython.bin           (BOARD=tildagon build)
#   0x4f0000 FAT image (vfs partition, 0x310000 bytes, sector size 4096)
# Offsets/flash args mirror scripts/merge-firmwares.sh from the badge repo.
#
# The FAT image is generated with ESP-IDF fatfsgen.py, PLAIN FAT (no wear
# levelling): MicroPython's esp32 port mounts the "vfs" partition through its
# own oofatfs VfsFat driver on the raw esp32.Partition block device
# (block_size 4096) - it does NOT use ESP-IDF's wear-levelling FAT layer.
set -e -o pipefail

HARNESS="$(cd "$(dirname "$0")" && pwd)"
REPO=/home/silvio/dev/badge-2024-software
WT=.claude/worktrees/editor-c-modules
BUILD_DIR_HOST="$REPO/$WT/micropython/ports/esp32/build-tildagon"

test -f "$BUILD_DIR_HOST/micropython.bin" || { echo "firmware not built"; exit 1; }

docker run --rm \
  -v "$REPO":/repo \
  -v "$HARNESS":/scratch \
  -u "$(id -u):$(id -g)" \
  -e HOME=/tmp \
  espressif/idf:v5.5.1 bash -c '
set -e -o pipefail
B=/repo/'"$WT"'/micropython/ports/esp32/build-tildagon
cd /scratch

# 1. FAT image for the vfs partition (3211264 bytes = 0x310000)
rm -f fatfs.img
python "$IDF_PATH/components/fatfs/fatfsgen.py" \
    --partition_size 3211264 \
    --sector_size 4096 \
    --long_name_support \
    --output_file fatfs.img \
    fatroot
test "$(stat -c %s fatfs.img)" = "3211264"

# 2. Merged firmware padded to the full 8MiB flash
python -m esptool --chip esp32s3 merge_bin \
    -o flash-tildagon.bin \
    --flash_mode dio --flash_size 8MB --flash_freq 80m \
    --fill-flash-size 8MB \
    0x0     "$B/bootloader/bootloader.bin" \
    0x8000  "$B/partition_table/partition-table.bin" \
    0xd000  "$B/ota_data_initial.bin" \
    0x10000 "$B/micropython.bin"

# 3. Splice the FAT image into the vfs partition at 0x4f0000
dd if=fatfs.img of=flash-tildagon.bin bs=4096 seek=$((0x4f0000 / 4096)) conv=notrunc status=none
test "$(stat -c %s flash-tildagon.bin)" = "8388608"
echo "flash-tildagon.bin ready"
'
