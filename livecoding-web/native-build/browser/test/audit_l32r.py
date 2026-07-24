#!/usr/bin/env python3
"""Static l32r audit for natmod .mpy files (mpy 6.3, arch xtensawin).

Extracts the native fun_data blob of the single top-level raw code from a
natmod .mpy, decodes the entry trampoline (Xtensa J) and every L32R
instruction, and checks that each L32R target
    target = ((pc + 3) & ~3) + (one_extend(imm16) << 2)
lands inside the GOT/LIT pool at the front of fun_data (i.e. after the
3-byte trampoline, before the first function).  This is exactly the
property that was violated by the esp-clang l32r-slot bug (imm16 slots
left as LLVM layout garbage were *added* to mpy_ld's relocation, sending
every literal load ~64 KiB past the pool): see mpy_ld_esp_clang.patch.

Instruction decoding walks linearly from the trampoline like the hardware
would (density: narrow 2-byte if (b0 & 0x8) == 0x8 for op0 8..13, else
3-byte), restarting at each ENTRY instruction found by scanning; that is
robust for mpy_ld output because functions are 4-aligned and start with
ENTRY (0x36).

Usage: audit_l32r.py file.mpy [file.mpy ...]
Exit code 0 iff every file passes.
"""

import sys


def read_uint(buf, pos):
    val = 0
    while True:
        b = buf[pos]
        pos += 1
        val = (val << 7) | (b & 0x7F)
        if not (b & 0x80):
            return val, pos


def skip_qstr(buf, pos):
    ln, pos = read_uint(buf, pos)
    if ln & 1:  # static qstr
        return pos
    ln >>= 1
    return pos + ln + 1  # string + NUL


def extract_fun_data(path):
    buf = open(path, "rb").read()
    assert buf[:2] == b"M\x06", "not an mpy v6 file"
    arch = buf[2] >> 2
    assert arch in (9, 10), "not xtensa/xtensawin (arch=%d)" % arch
    pos = 4
    n_qstr, pos = read_uint(buf, pos)
    n_obj, pos = read_uint(buf, pos)
    assert n_obj == 0
    for _ in range(n_qstr):
        pos = skip_qstr(buf, pos)
    kind_len, pos = read_uint(buf, pos)
    assert kind_len & 3 == 2, "not MP_CODE_NATIVE_VIPER"
    fun_len = kind_len >> 3
    return buf[pos:pos + fun_len]


def audit(path):
    fun = extract_fun_data(path)
    print("%s: fun_data %d bytes" % (path, len(fun)))

    # entry trampoline: J instruction (op0=6 in low 6 bits of 3-byte insn)
    insn = fun[0] | fun[1] << 8 | fun[2] << 16
    assert insn & 0x3F == 6, "fun_data does not start with J"
    off = insn >> 6
    if off & 0x20000:
        off -= 0x40000
    entry = 0 + 4 + off
    print("  trampoline: j fun_data+0x%x" % entry)
    ok = fun[entry:entry + 1] == b"\x36" and fun[entry + 2] == 0
    print("  entry insn: %s (%s)" %
          (fun[entry:entry + 3].hex(), "ENTRY ok" if ok else "NOT AN ENTRY"))
    good = ok

    # first ENTRY == start of code; everything between trampoline pad and it
    # is the GOT/LIT pool (plus any .space padding)
    first_fn = entry
    p = 4
    while p < len(fun) - 2:
        if fun[p] == 0x36 and fun[p + 2] == 0 and p % 4 == 0:
            first_fn = min(first_fn, p)
            break
        p += 4
    print("  literal pool: fun_data[4:0x%x)" % first_fn)

    # walk instructions from first_fn
    p = first_fn
    n_l32r = 0
    while p < len(fun) - 1:
        b0 = fun[p]
        if b0 == 0 and fun[p + 1] == 0:
            # zero padding between 4-aligned functions (gcc emits it)
            p = (p + 4) & ~3
            continue
        if b0 & 0x8 and (b0 & 0xF) >= 0x8:  # narrow 2-byte (op0 8..13)
            size = 2
        else:
            size = 3
        if size == 3 and (b0 & 0xF) == 0x1 and p + 2 < len(fun):  # L32R RI16
            imm = fun[p + 1] | fun[p + 2] << 8
            target = ((p + 3) & ~3) + ((imm - 0x10000) << 2)
            in_pool = 4 <= target < first_fn and target % 4 == 0
            print("    %#06x: l32r a%-2d imm16=0x%04x -> fun_data+%#x %s"
                  % (p, b0 >> 4, imm, target,
                     "OK(pool)" if in_pool else "*** OUT OF POOL ***"))
            good &= in_pool
            n_l32r += 1
        p += size
    print("  %d l32r checked: %s" % (n_l32r, "ALL OK" if good else "FAIL"))
    return good


if __name__ == "__main__":
    results = [audit(p) for p in sys.argv[1:]]
    sys.exit(0 if all(results) else 1)
