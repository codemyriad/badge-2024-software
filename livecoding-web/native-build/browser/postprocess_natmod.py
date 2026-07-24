#!/usr/bin/env python3
"""postprocess_natmod.py — make a clang-built Xtensa natmod object mpy_ld-ready.

One pure-Python pass over the ELF replacing the two object fixups of the
clang natmod pipeline (see clang-xtensa FINDINGS):

1. ``llvm-objcopy --rename-section .rodata=.data.rel.ro``
   esp-clang compiles without -fpic (its Xtensa backend rejects PIC), so
   const data that carries relocations lands in ``.rodata``.  Stock
   mpy_ld.py routes ``.rodata`` relocations through do_relocation_text,
   which rejects global-symbol R_XTENSA_32 entries; ``.data.rel.ro``
   relocations go through do_relocation_data, which handles them.  The
   matching ``.rela.rodata`` section is renamed too (as llvm-objcopy does).
   Only sections named exactly ``.rodata``/``.rela.rodata`` are touched;
   ``.rodata.str1.1`` (merged strings, no relocations) keeps its name.

2. ``fix_literal_addends.py``
   For a literal pointing at section+offset, gcc emits reloc ``section + 0``
   with the offset stored in the literal's data word; clang stores 0 in the
   data word and puts the offset in the RELA addend.  mpy_ld's
   build_got_xtensa asserts ``r_addend == 0`` for STT_SECTION literal
   relocations, so the addend is folded into the data word and zeroed.

Both transforms only edit section headers, the section-name string table,
RELA entries and literal data words; mpy_ld reads the object structurally,
so the resulting .mpy is byte-identical to the objcopy pipeline's (proved
in test/test_postprocess.py for fastcode, features1 and framebuf).

If ``.data.rel.ro`` does not fit in the existing section-header string
table, the whole table is relocated to EOF and grown (sh_name/sh_offset/
sh_size updated; the old table bytes stay behind as dead space, which ELF
readers ignore).

CLI (in place, one or more objects):

    postprocess_natmod.py <obj> [<obj> ...]

Dependencies: stdlib + pyelftools.  No subprocesses, no mmap — safe under
Pyodide/Emscripten FS.
"""

import io
import struct
import sys

from elftools.elf.elffile import ELFFile

# ELF32 structure layouts (Xtensa is always ELF32 little-endian).
RELA_ENTRY = struct.Struct("<III")  # r_offset, r_info, r_addend
SHDR_SH_NAME_OFF = 0  # offsets of fields inside an Elf32_Shdr
SHDR_SH_OFFSET_OFF = 16
SHDR_SH_SIZE_OFF = 20

# Rename map, ordered so that ".rela.data.rel.ro" is appended (if needed)
# before ".data.rel.ro" is looked up — the latter is then found as a
# NUL-terminated suffix of the former, costing zero extra bytes.
RENAMES = (
    (".rela.rodata", ".rela.data.rel.ro"),
    (".rodata", ".data.rel.ro"),
)


def _find_strtab_name(table, name):
    """Return the offset of NUL-terminated `name` inside `table`, or None.

    Any position where the bytes ``name + NUL`` occur is a valid string
    table reference (including suffixes of longer names).
    """
    pos = table.find(name.encode("ascii") + b"\0")
    return None if pos == -1 else pos


def _shdr_pos(elf, index):
    """File offset of section header `index`."""
    return elf["e_shoff"] + index * elf["e_shentsize"]


def rename_rodata(data, elf):
    """Rename .rodata -> .data.rel.ro (+ .rela.rodata) in `data`, in place.

    Returns the list of (old, new) renames performed.
    """
    section_names = [s.name for s in elf.iter_sections()]
    wanted = [(old, new) for old, new in RENAMES if old in section_names]
    if not wanted:
        return []

    shstrndx = elf["e_shstrndx"]
    if not 0 < shstrndx < elf["e_shnum"]:
        raise ValueError("bad e_shstrndx {}".format(shstrndx))
    shstrtab = elf.get_section(shstrndx)
    tab_off = shstrtab["sh_offset"]
    tab_size = shstrtab["sh_size"]
    table = bytes(data[tab_off : tab_off + tab_size])

    # Resolve each new name to an offset in the (possibly grown) table.
    append = bytearray()
    name_offset = {}
    for _old, new in wanted:
        pos = _find_strtab_name(table + bytes(append), new)
        if pos is None:
            pos = tab_size + len(append)
            append += new.encode("ascii") + b"\0"
        name_offset[new] = pos

    if append:
        if tab_off + tab_size == len(data):
            # Table already sits at EOF: extend it in place.
            data += bytes(append)
        else:
            # Relocate table (content + new names) to EOF.  The old copy
            # stays behind as unreferenced padding.
            tab_off = len(data)
            data += table + bytes(append)
            struct.pack_into(
                "<I", data, _shdr_pos(elf, shstrndx) + SHDR_SH_OFFSET_OFF, tab_off
            )
        struct.pack_into(
            "<I",
            data,
            _shdr_pos(elf, shstrndx) + SHDR_SH_SIZE_OFF,
            tab_size + len(append),
        )

    renamed = []
    for idx, s in enumerate(elf.iter_sections()):
        for old, new in wanted:
            if s.name == old:
                struct.pack_into(
                    "<I", data, _shdr_pos(elf, idx) + SHDR_SH_NAME_OFF, name_offset[new]
                )
                renamed.append((old, new))
    return renamed


def fix_literal_addends(data, elf):
    """Move section-relative literal RELA addends into the literal data words.

    Exactly what fix_literal_addends.py did: for every RELA entry targeting
    a .literal* section whose symbol is STT_SECTION and whose addend is
    non-zero, add the addend into the 32-bit literal data word and zero the
    addend.  Named-symbol addends are left alone (mpy_ld applies those
    itself).  Returns the number of patched relocations.
    """
    symtab = elf.get_section_by_name(".symtab")
    nfix = 0
    for sec in elf.iter_sections():
        if sec["sh_type"] != "SHT_RELA":
            continue
        target = elf.get_section(sec["sh_info"])
        if not target.name.startswith(".literal"):
            continue
        base = sec["sh_offset"]
        for i in range(sec["sh_size"] // RELA_ENTRY.size):
            off = base + i * RELA_ENTRY.size
            r_offset, r_info, r_addend = RELA_ENTRY.unpack_from(data, off)
            if r_addend == 0:
                continue
            sym = symtab.get_symbol(r_info >> 8)
            if sym.entry["st_info"]["type"] != "STT_SECTION":
                continue
            word_off = target["sh_offset"] + r_offset
            (existing,) = struct.unpack_from("<I", data, word_off)
            struct.pack_into(
                "<I", data, word_off, (existing + r_addend) & 0xFFFFFFFF
            )
            RELA_ENTRY.pack_into(data, off, r_offset, r_info, 0)
            nfix += 1
    return nfix


def process(path):
    """Post-process one clang-built Xtensa object, in place."""
    with open(path, "rb") as f:
        data = bytearray(f.read())

    elf = ELFFile(io.BytesIO(bytes(data)))
    if elf.elfclass != 32 or not elf.little_endian:
        raise ValueError("{}: expected ELF32 little-endian".format(path))
    if elf["e_type"] != "ET_REL":
        raise ValueError("{}: expected relocatable object".format(path))

    # Order matters for neither transform (they touch disjoint bytes), but
    # the literal fix reads section contents via the pre-rename headers, so
    # run it first while `elf`'s view of the file is exact.
    nfix = fix_literal_addends(data, elf)
    renamed = rename_rodata(data, elf)

    with open(path, "wb") as f:
        f.write(data)

    print(
        "postprocess_natmod: {}: renamed [{}], patched {} literal addend(s)".format(
            path,
            ", ".join("{} -> {}".format(old, new) for old, new in renamed) or "-",
            nfix,
        )
    )


def main(argv):
    if len(argv) < 2:
        print(__doc__.strip().splitlines()[0], file=sys.stderr)
        print("usage: postprocess_natmod.py <obj> [<obj> ...]", file=sys.stderr)
        return 2
    for path in argv[1:]:
        process(path)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
