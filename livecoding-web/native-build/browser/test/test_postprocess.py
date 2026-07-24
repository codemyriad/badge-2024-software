#!/usr/bin/env python3
"""Byte-identity + correctness proof for the clang natmod pipeline pieces
owned by this repo: postprocess_natmod.py and mpy_ld_esp_clang.patch.

For fastcode, features1 and framebuf (framebuf exercises 41 literal addend
fixups) this test:

1. applies mpy_ld_esp_clang.patch to a pristine copy of the worktree's
   micropython/tools/mpy_ld.py (proves the patch still applies when the
   micropython pin moves),
2. builds each module with the browser pipeline: clang (NO padding
   injection - patch hunk 1 makes it unnecessary), postprocess_natmod.py
   (replacing ``llvm-objcopy --rename-section`` + fix_literal_addends.py),
   patched mpy_ld, mpy-tool merge (PYTHONHASHSEED=0),
3. asserts byte-identity with the reference artifacts produced by the
   objcopy-based host pipeline (build-natmod-clang.sh), fastcode
   additionally with the QEMU-validated fastcode-clang.mpy,
4. runs audit_l32r.py on every built .mpy: each L32R must resolve into the
   GOT/LIT pool.  This is the check that would have caught the l32r-slot
   crash (LLVM MC leaves garbage imm16 slots that stock mpy_ld *added*
   into its relocation, sending every literal load ~64 KiB out of the
   module - instant InstrFetchProhibited/reboot at import),
5. rebuilds fastcode a second time and asserts determinism.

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
MPY_LD_PATCH = os.path.join(BROWSER_DIR, "mpy_ld_esp_clang.patch")
AUDIT = os.path.join(HERE, "audit_l32r.py")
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
        and shutil.which("patch") is not None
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


def make_patched_tools(dest):
    """Copy the pure-python link tools out of the worktree micropython and
    apply mpy_ld_esp_clang.patch to mpy_ld.py.  Mirrors what the bundle
    re-assembly instructions in ../README.md do for mp-natmod.tar.gz."""
    tools = os.path.join(dest, "tools")
    py = os.path.join(dest, "py")
    os.makedirs(tools)
    os.makedirs(py)
    for name in ("mpy_ld.py", "mpy-tool.py", "ar_util.py"):
        shutil.copy(os.path.join(MICROPYTHON, "tools", name), tools)
    # mpy_ld.py / mpy-tool.py import makeqstrdata from ../py
    shutil.copy(os.path.join(MICROPYTHON, "py", "makeqstrdata.py"), py)
    subprocess.run(
        ["patch", os.path.join(tools, "mpy_ld.py"), MPY_LD_PATCH],
        check=True, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
    )
    return tools


def build_module(mod, src, outdir, env, mptools):
    """The browser natmod pipeline (no padding, postprocess, patched mpy_ld)."""
    build = os.path.join(outdir, "build")
    os.makedirs(build, exist_ok=True)

    # 1. qstr/config preprocess (pure python, arch independent)
    run([sys.executable, os.path.join(mptools, "mpy_ld.py"),
         "--arch", "xtensawin", "--preprocess",
         "-o", os.path.join(build, mod + ".config.h"), src],
        cwd=outdir, env=env)

    # 2. compile with the native esp-clang driver, straight from the source
    #    (no '__asm__(".space 4");' padding: patch hunk 1 lets mpy_ld handle
    #    mpy_init at .text offset 0)
    obj = os.path.join(build, mod + ".o")
    run([CLANG] + CFLAGS + [
         "-I" + os.path.dirname(src), "-I" + os.path.join(SCRATCH, "mp"),
         "-DMP_CONFIGFILE=<%s>" % os.path.join(build, mod + ".config.h"),
         "-o", obj, "-c", src],
        cwd=outdir, env=env)

    # 3. THE STEP UNDER TEST — replaces llvm-objcopy + fix_literal_addends.py
    run([sys.executable, POSTPROCESS, obj], cwd=outdir, env=env)

    # 4+5. patched mpy_ld + mpy-tool merge, relative paths from outdir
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
        # patch application is itself part of the proof
        cls.mptools = make_patched_tools(os.path.join(OUT_ROOT, "mp"))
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
        built = build_module(mod, src, outdir, self.env, self.mptools)
        built_sha = sha256(built)
        for reference in [ref] + extra_refs:
            self.assertEqual(
                built_sha, sha256(reference),
                "%s: built .mpy differs from %s" % (mod, reference),
            )
        # every l32r must land in the GOT/LIT pool (the l32r-slot crash check)
        audit = subprocess.run(
            [sys.executable, AUDIT, built],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        )
        self.assertEqual(
            audit.returncode, 0,
            "%s: audit_l32r failed:\n%s" % (mod, audit.stdout.decode()),
        )
        line = "%s: %d bytes sha256=%s BYTE-IDENTICAL to %s; l32r audit OK" % (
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

    def test_fastcode_deterministic(self):
        src, _ref, _extra = MODULES["fastcode"]
        shas = []
        for i in (1, 2):
            outdir = os.path.join(OUT_ROOT, "fastcode-det%d" % i)
            os.makedirs(outdir, exist_ok=True)
            shas.append(sha256(
                build_module("fastcode", src, outdir, self.env, self.mptools)))
        self.assertEqual(shas[0], shas[1], "pipeline output is not deterministic")
        type(self).proof.append(
            "fastcode built twice: identical sha256=%s (deterministic)" % shas[0])


if __name__ == "__main__":
    unittest.main(verbosity=2)
