# fastcode.py — what the browser preview runs in place of native/fastcode.c
# (a browser can't execute ESP32-S3 machine code; the badge gets the real
# compiled fastcode.mpy, and this file never leaves the editor).
#
# The editor checks automatically that this file and the C module export the
# same names, and warns in the console when they drift. What the functions
# *do* is not checked (yet) — if this file and the C disagree, the preview
# shows something the badge won't. Editing one? Touch the other.


def add(a, b):
    return a + b
