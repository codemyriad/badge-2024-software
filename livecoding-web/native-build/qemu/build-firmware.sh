#!/bin/bash
# Build the Tildagon badge firmware (BOARD=tildagon) inside espressif/idf:v5.5.1.
#
# Replicates scripts/build.sh from the badge repo, with one environment
# accommodation: the checkout is a *git worktree*, so the micropython
# submodule's .git file is a relative pointer into the main repo's .git dir.
# We therefore mount the WHOLE main repo at /repo (relative gitdirs then
# resolve) and cd into the worktree, instead of mounting the worktree at
# /firmware like stock build.sh assumes.
# GITHUB_WORKSPACE=/repo makes components/st3m/host-tools/version.py run
# `git describe` against the main checkout (only affects the version string).
set -e -o pipefail

REPO=/home/silvio/dev/badge-2024-software
WT=.claude/worktrees/editor-c-modules

exec docker run --rm \
  -v "$REPO":/repo \
  -u "$(id -u):$(id -g)" \
  -e HOME=/tmp \
  -e GITHUB_WORKSPACE=/repo \
  espressif/idf:v5.5.1 bash -c '
set -e -o pipefail
git config --global --add safe.directory "*"
FW=/repo/'"$WT"'
cd "$FW/micropython"
make -C mpy-cross -j"$(nproc)"
cd ports/esp32/boards
ln -sfn ../../../../tildagon ./tildagon
cd ..
make submodules BOARD=tildagon USER_C_MODULES="$FW/drivers/micropython.cmake"
make BOARD=tildagon USER_C_MODULES="$FW/drivers/micropython.cmake"

# QEMU accommodation (documented deviation): Espressif QEMU emulates the SPI
# flash QE bit poorly; ESP-IDF documents that images run under QEMU must use
# DIO/DOUT. Stock Tildagon uses QIO (tildagon/sdkconfig.board). With QIO the
# app aborts in esp_flash_init_default_chip(). Flip the generated sdkconfig
# to DIO and rebuild. This changes flash I/O mode ONLY - it does not touch
# the MicroPython .mpy loader or memory configuration.
if [ "'"${1:-}"'" = "dio" ]; then
  sed -i \
    -e "s/^CONFIG_ESPTOOLPY_FLASHMODE_QIO=y/# CONFIG_ESPTOOLPY_FLASHMODE_QIO is not set/" \
    -e "s/^# CONFIG_ESPTOOLPY_FLASHMODE_DIO is not set/CONFIG_ESPTOOLPY_FLASHMODE_DIO=y/" \
    build-tildagon/sdkconfig
  make BOARD=tildagon USER_C_MODULES="$FW/drivers/micropython.cmake"
fi
'
