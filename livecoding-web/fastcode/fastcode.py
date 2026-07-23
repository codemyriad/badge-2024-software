# fastcode.py — simulator fallback for native/fastcode.c
#
# The browser preview imports THIS file instead of the compiled fastcode.mpy
# (browsers can't run ESP32-S3 machine code). Keep it behaviour-identical to
# the C module. It is not installed on the badge — there the native .mpy is
# the real thing (MicroPython would prefer .py over .mpy, shadowing it).


def add(a, b):
    return a + b
