#!/usr/bin/env python3
"""Byte-identity proof for postprocess_natmod.py.

Rebuilds fastcode, features1 and framebuf (framebuf exercises 41 literal
addend fixups) with the native esp-clang driver, replacing the
``llvm-objcopy --rename-section`` + ``fix_literal_addends.py`` steps with
postprocess_natmod.py, then links with the stock worktree
micropython/tools/mpy_ld.py and merges with mpy-tool.py
(PYTHONHASHSEED=0), and asserts the resulting .mpy files are
byte-identical to the reference artifacts produced by the original
objcopy pipeline (fastcode additionally to the QEMU-validated
fastcode-clang.mpy).

Needs the clang-xtensa scratch area (esp-clang toolchain + reference
builds); skips cleanly when it is absent.  Override its location with
CLANG_XTENSA_SCRATCH.  Run with pytest or:

    python3 -m unittest test_postprocess.py -v

Built .mpy files and a PROOF.txt summary land in test/out/ (gitignored).
"""

import hashlib
import os
import shutil
import subprocess
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
BROWSER_DIR = os.path.dirname(HERE)
WORKTREE = os.path.abspath(os.path.join(BROWSER_DIR, "..", "..", ".."))
MICROPYTHON = os.path.join(WORKTREE, "micropython")
POSTPROCESS = os.path.join(BROWSER_DIR, "postprocess_natmod.py")
OUT_ROOT = os.path.join(HERE, "out")

SCRATCH = os.environ.get(
    "CLANG_XTENSA_SCRATCH",
    "/tmp/claude-1000/-home-silvio-dev-badge-2024-software/"
    "6e90a876-226d-4727-a773-dfacf5bafa13/scratchpad/clang-xtensa",
)
CLANG = os.path.join(SCRATCH, "esp-clang", "bin", "clang")
PYLIB = os.path.join(SCRATCH, "pylib")  # pyelftools + ar for mpy_ld
LIBRT = os.path.join(
    SCRATCH, "esp-clang", "lib", "clang-runtimes", "xtensa-esp-unknown-elf",
    "esp32", "lib",
)

# module -> (source file, reference .mpy from the objcopy pipeline,
#            extra known-good references)
MODULES = {
    "fastcode": (
        os.path.join(SCRATCH, "clangbuild", "fastcode.c"),
        os.path.join(SCRATCH, "fastcode-clang-build", "fastcode.mpy"),
        [os.path.join(SCRATCH, "fastcode-clang.mpy")],  # QEMU-validated
    ),
    "features1": (
        os.path.join(SCRATCH, "mp", "examples", "natmod", "features1", "features1.c"),
        os.path.join(SCRATCH, "features1-clang", "features1.mpy"),
        [],
    ),
    "framebuf": (
        os.path.join(SCRATCH, "mp", "examples", "natmod", "framebuf", "framebuf.c"),
        os.path.join(SCRATCH, "framebuf-clang", "framebuf.mpy"),
        [],
    ),
}

CFLAGS = [
    "--target=xtensa-esp-unknown-elf", "-mcpu=esp32",
    "-std=c99", "-Os", "-Wall", "-Werror", "-Wno-typedef-redefinition",
    "-DNDEBUG", "-DNO_QSTR", "-DMICROPY_ENABLE_DYNRUNTIME",
    "-fno-common", "-U_FORTIFY_SOURCE",
    "-DMICROPY_FLOAT_IMPL=MICROPY_FLOAT_IMPL_FLOAT",
]


def toolchain_available():
    return (
        os.path.isfile(CLANG)
        and os.access(CLANG, os.X_OK)
        and os.path.isdir(PYLIB)
        and all(
            os.path.isfile(p)
            for src, ref, extra in MODULES.values()
            for p in [src, ref] + extra
        )
    )


def sha256(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def run(cmd, cwd, env):
    subprocess.run(cmd, cwd=cwd, env=env, check=True,
                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT)


def build_module(mod, src, outdir, env):
    """The clang natmod pipeline with postprocess_natmod.py as step 3."""
    build = os.path.join(outdir, "build")
    os.makedirs(build, exist_ok=True)
    mptools = os.path.join(MICROPYTHON, "tools")

    # 1. qstr/config preprocess (pure python, arch independent)
    run([sys.executable, os.path.join(mptools, "mpy_ld.py"),
         "--arch", "xtensawin", "--preprocess",
         "-o", os.path.join(build, mod + ".config.h"), src],
        cwd=outdir, env=env)

    # 2. inject 4 bytes of .text padding (mpy_init must not sit at offset 0)
    with open(src) as f:
        source = f.read()
    pad_c = os.path.join(build, mod + ".pad.c")
    with open(pad_c, "w") as f:
        f.write('__asm__(".space 4");\n' + source)

    # 3. compile with the native esp-clang driver
    obj = os.path.join(build, mod + ".o")
    run([CLANG] + CFLAGS + [
         "-I" + os.path.dirname(src), "-I" + os.path.join(SCRATCH, "mp"),
         "-DMP_CONFIGFILE=<%s>" % os.path.join(build, mod + ".config.h"),
         "-o", obj, "-c", pad_c],
        cwd=outdir, env=env)

    # 4. THE STEP UNDER TEST — replaces llvm-objcopy + fix_literal_addends.py
    run([sys.executable, POSTPROCESS, obj], cwd=outdir, env=env)

    # 5+6. stock worktree mpy_ld + mpy-tool merge, relative paths from outdir
    #      (matches the reference pipeline, keeps the embedded source qstr short)
    run([sys.executable, os.path.join(mptools, "mpy_ld.py"),
         "--arch", "xtensawin", "--qstrs", "build/%s.config.h" % mod,
         "-l", os.path.join(LIBRT, "libclang_rt.builtins.a"),
         "-l", os.path.join(LIBRT, "libm.a"),
         "-o", "build/%s.native.mpy" % mod, "build/%s.o" % mod],
        cwd=outdir, env=env)
    run([sys.executable, os.path.join(mptools, "mpy-tool.py"),
         "--merge", "-o", mod + ".mpy", "build/%s.native.mpy" % mod],
        cwd=outdir, env=env)
    return os.path.join(outdir, mod + ".mpy")


@unittest.skipUnless(
    toolchain_available(),
    "clang-xtensa scratch toolchain not available (set CLANG_XTENSA_SCRATCH)",
)
class TestPostprocessByteIdentity(unittest.TestCase):
    maxDiff = None

    @classmethod
    def setUpClass(cls):
        shutil.rmtree(OUT_ROOT, ignore_errors=True)
        os.makedirs(OUT_ROOT)
        cls.env = dict(
            os.environ,
            PYTHONHASHSEED="0",
            PYTHONPATH=PYLIB,
            PYTHONDONTWRITEBYTECODE="1",
        )
        cls.proof = []

    @classmethod
    def tearDownClass(cls):
        if cls.proof:
            with open(os.path.join(OUT_ROOT, "PROOF.txt"), "w") as f:
                f.write("\n".join(cls.proof) + "\n")

    def check_module(self, mod):
        src, ref, extra_refs = MODULES[mod]
        outdir = os.path.join(OUT_ROOT, mod)
        os.makedirs(outdir, exist_ok=True)
        built = build_module(mod, src, outdir, self.env)
        built_sha = sha256(built)
        for reference in [ref] + extra_refs:
            self.assertEqual(
                built_sha, sha256(reference),
                "%s: built .mpy differs from %s" % (mod, reference),
            )
        line = "%s: %d bytes sha256=%s BYTE-IDENTICAL to %s" % (
            mod, os.path.getsize(built), built_sha,
            ", ".join([ref] + extra_refs),
        )
        type(self).proof.append(line)

    def test_fastcode(self):
        self.check_module("fastcode")

    def test_features1(self):
        self.check_module("features1")

    def test_framebuf(self):
        self.check_module("framebuf")


if __name__ == "__main__":
    unittest.main(verbosity=2)
