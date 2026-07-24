#!/usr/bin/env python3
"""Tests for the native-module compile pipeline.

Run standalone:

    python3 livecoding-web/native-build/test_native_build.py

Unit tests mock the docker backend.  Integration tests (real docker builds
against the pinned espressif/idf image) only run when RUN_DOCKER_TESTS=1:

    RUN_DOCKER_TESTS=1 python3 livecoding-web/native-build/test_native_build.py
"""

import base64
import http.client
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import build_natmod as bn

RUN_DOCKER_TESTS = os.environ.get("RUN_DOCKER_TESTS") == "1"

# --- fixtures: real output captured from espressif/idf:v5.5.1 builds ----------
# (post-sentinel container stdout, i.e. exactly what DockerBackend returns)

OK_OUTPUT = """\
GEN build/fastcode.config.h
CC fastcode.c
LINK build/fastcode.o
arch:         EM_XTENSA
text size:    97
rodata size:  8
bss size:     0
GOT entries:  3
GEN fastcode.mpy
"""

SYNERR_OUTPUT = """\
GEN build/synerr.config.h
CC synerr.c
synerr.c: In function 'broken':
synerr.c:5:5: error: expected ',' or ';' before 'return'
    5 |     return mp_obj_new_int(a);
      |     ^~~~~~
synerr.c:4:14: error: unused variable 'a' [-Werror=unused-variable]
    4 |     mp_int_t a = mp_obj_get_int(a_obj)
      |              ^
synerr.c:6:1: error: no return statement in function returning non-void [-Werror=return-type]
    6 | }
      | ^
cc1: all warnings being treated as errors
make: *** [/mpy/py/dynruntime.mk:227: build/synerr.o] Error 1
"""

UNDEF_OUTPUT = """\
GEN build/undef.config.h
CC undef.c
LINK build/undef.o
LinkError: build/undef.o: undefined symbol: nonexistent_symbol
make: *** [/mpy/py/dynruntime.mk:242: build/undef.native.mpy] Error 1
"""

# Valid xtensawin natmod header: 'M', version 6, (arch 10 << 2) | sub 3.
GOOD_MPY = bytes([0x4D, 6, (10 << 2) | 3, 31]) + b"\x00fake-payload"

FASTCODE_C = """\
#include "py/dynruntime.h"

static mp_obj_t add(mp_obj_t a_obj, mp_obj_t b_obj) {
    mp_int_t a = mp_obj_get_int(a_obj);
    mp_int_t b = mp_obj_get_int(b_obj);
    return mp_obj_new_int(a + b);
}
static MP_DEFINE_CONST_FUN_OBJ_2(add_obj, add);

mp_obj_t mpy_init(mp_obj_fun_bc_t *self, size_t n_args, size_t n_kw, mp_obj_t *args) {
    MP_DYNRUNTIME_INIT_ENTRY

    mp_store_global(MP_QSTR_add, MP_OBJ_FROM_PTR(&add_obj));

    MP_DYNRUNTIME_INIT_EXIT
}
"""


def request_for(name, source, extra=None):
    sources = {f"native/{name}.c": source}
    if extra:
        sources.update(extra)
    return {"arch": "xtensawin", "modules": [{"name": name, "sources": sources}]}


class FakeBackend:
    """Stands in for DockerBackend: records calls, writes a canned artifact."""

    def __init__(self, returncode=0, output=OK_OUTPUT, mpy=GOOD_MPY):
        self.returncode = returncode
        self.output = output
        self.mpy = mpy
        self.calls = []

    def __call__(self, mod_name, work_root):
        self.calls.append(mod_name)
        if self.returncode == 0 and self.mpy is not None:
            path = os.path.join(work_root, mod_name, f"{mod_name}.mpy")
            with open(path, "wb") as f:
                f.write(self.mpy)
        return self.returncode, self.output


class TempCacheMixin:
    def setUp(self):
        super().setUp()
        self.cache_root = tempfile.mkdtemp(prefix="natmod-cache-")
        self.addCleanup(shutil.rmtree, self.cache_root, True)

    def build(self, request, backend=None, use_cache=True):
        return bn.handle_request(request, use_cache=use_cache,
                                 backend=backend or FakeBackend(),
                                 cache_root=self.cache_root)


# --- validation ----------------------------------------------------------------

class TestValidation(TempCacheMixin, unittest.TestCase):
    def assertRejected(self, request, *fragments):
        backend = FakeBackend()
        resp = self.build(request, backend=backend)
        self.assertFalse(resp["success"])
        self.assertEqual(backend.calls, [], "rejected request must not build")
        self.assertEqual(resp["artifacts"], {})
        blob = " | ".join(d["message"] for d in resp["diagnostics"])
        for fragment in fragments:
            self.assertIn(fragment, blob)

    def test_not_an_object(self):
        self.assertRejected([1, 2], "JSON object")
        self.assertRejected("hi", "JSON object")

    def test_wrong_arch(self):
        self.assertRejected({"arch": "x64", "modules": []}, "unsupported arch")
        self.assertRejected({"modules": []}, "unsupported arch")

    def test_modules_shape(self):
        self.assertRejected({"arch": "xtensawin", "modules": {}}, "must be a list")
        self.assertRejected({"arch": "xtensawin", "modules": []}, "no modules")
        self.assertRejected({"arch": "xtensawin", "modules": ["x"]},
                            "must be an object")

    def test_bad_module_names(self):
        for name in ["", "Fast", "9lives", "has-dash", "a" * 33, "with space"]:
            req = {"arch": "xtensawin",
                   "modules": [{"name": name,
                                "sources": {f"native/{name}.c": ""}}]}
            resp = self.build(req)
            self.assertFalse(resp["success"], f"accepted bad name {name!r}")

    def test_reserved_module_name(self):
        self.assertRejected(request_for("math", "int x;"), "already exists")

    def test_reserved_list_matches_files_js(self):
        # the deny list is duplicated from web/src/files.js — diff them
        files_js = os.path.join(HERE, os.pardir, "web", "src", "files.js")
        with open(files_js, "r", encoding="utf-8") as f:
            text = f.read()
        import re
        m = re.search(r"RESERVED_MODULES = new Set\(\[(.*?)\]\)", text, re.S)
        self.assertIsNotNone(m, "RESERVED_MODULES not found in files.js")
        js_names = set(re.findall(r'"([a-z0-9_]+)"', m.group(1)))
        self.assertEqual(js_names, set(bn.RESERVED_MODULES))

    def test_duplicate_module_names(self):
        req = {"arch": "xtensawin", "modules": [
            {"name": "dup", "sources": {"native/dup.c": ""}},
            {"name": "dup", "sources": {"native/dup.c": ""}},
        ]}
        self.assertRejected(req, "duplicate")

    def test_path_traversal_and_bad_paths(self):
        bad_paths = [
            "../evil.c", "/etc/passwd", "native/../../evil.c",
            "native/../evil.c", "native/sub/dir.c", "evil.c", "native/evil.py",
            "native/evil.cpp", "native/EVIL.c", "native\\evil.c",
            "native/.c", "native/..c", "native/", "native/evil.c ",
        ]
        for path in bad_paths:
            req = {"arch": "xtensawin",
                   "modules": [{"name": "evil",
                                "sources": {"native/evil.c": "", path: ""}}]}
            resp = self.build(req)
            self.assertFalse(resp["success"], f"accepted bad path {path!r}")

    def test_missing_main_c_file(self):
        req = {"arch": "xtensawin",
               "modules": [{"name": "foo", "sources": {"native/bar.h": ""}}]}
        self.assertRejected(req, "missing native/foo.c")

    def test_extra_c_file_rejected(self):
        req = {"arch": "xtensawin",
               "modules": [{"name": "foo",
                            "sources": {"native/foo.c": "", "native/bar.c": ""}}]}
        self.assertRejected(req, "only native/foo.c is compiled")

    def test_too_many_modules(self):
        mods = [{"name": f"mod{i}", "sources": {f"native/mod{i}.c": ""}}
                for i in range(9)]
        self.assertRejected({"arch": "xtensawin", "modules": mods},
                            "too many modules")

    def test_too_many_files_per_module(self):
        sources = {"native/foo.c": ""}
        for i in range(16):
            sources[f"native/hdr{i}.h"] = ""
        req = {"arch": "xtensawin",
               "modules": [{"name": "foo", "sources": sources}]}
        self.assertRejected(req, "too many files")

    def test_file_too_large(self):
        big = "x" * (256 * 1024 + 1)
        req = request_for("foo", "", extra={"native/big.h": big})
        self.assertRejected(req, "file too large")

    def test_total_too_large(self):
        chunk = "y" * (250 * 1024)  # 5 x 250KB > 1MB, each under the file cap
        extra = {f"native/h{c}.h": chunk for c in "abcde"}
        req = request_for("foo", "", extra=extra)
        self.assertRejected(req, "request too large")

    def test_source_content_must_be_string(self):
        req = {"arch": "xtensawin",
               "modules": [{"name": "foo",
                            "sources": {"native/foo.c": 42}}]}
        self.assertRejected(req, "must be a string")


# --- build orchestration (mocked backend) -----------------------------------------

class TestBuild(TempCacheMixin, unittest.TestCase):
    def test_success_response(self):
        backend = FakeBackend()
        resp = self.build(request_for("fastcode", FASTCODE_C), backend=backend)
        self.assertTrue(resp["success"])
        self.assertEqual(backend.calls, ["fastcode"])
        self.assertEqual(list(resp["artifacts"]), ["fastcode.mpy"])
        self.assertEqual(base64.b64decode(resp["artifacts"]["fastcode.mpy"]),
                         GOOD_MPY)
        self.assertEqual(resp["diagnostics"], [])
        self.assertIn("GEN fastcode.mpy", resp["rawOutput"])
        self.assertEqual(resp["toolchain"]["id"], bn.TOOLCHAIN_ID)
        self.assertEqual(resp["toolchain"]["arch"], "xtensawin")
        self.assertEqual(resp["toolchain"]["mpy"], "6.3")

    def test_module_dir_layout(self):
        seen = {}

        def backend(mod_name, work_root):
            mod_dir = os.path.join(work_root, mod_name)
            seen["files"] = sorted(os.listdir(mod_dir))
            with open(os.path.join(mod_dir, "Makefile")) as f:
                seen["makefile"] = f.read()
            with open(os.path.join(mod_dir, f"{mod_name}.mpy"), "wb") as f:
                f.write(GOOD_MPY)
            return 0, OK_OUTPUT

        req = request_for("fastcode", FASTCODE_C,
                          extra={"native/helper.h": "#define HELP 1\n"})
        resp = self.build(req, backend=backend)
        self.assertTrue(resp["success"])
        # sources copied flat, Makefile generated (listing taken pre-build)
        self.assertEqual(seen["files"], ["Makefile", "fastcode.c", "helper.h"])
        self.assertIn("MPY_DIR = /mpy", seen["makefile"])
        self.assertIn("MOD = fastcode", seen["makefile"])
        self.assertIn("SRC = fastcode.c", seen["makefile"])
        self.assertIn("ARCH = xtensawin", seen["makefile"])
        self.assertIn("include $(MPY_DIR)/py/dynruntime.mk", seen["makefile"])

    def test_bad_mpy_header_fails(self):
        for bad in [b"", b"MPYX", bytes([0x4D, 5, (10 << 2) | 3, 31]),
                    bytes([0x4D, 6, (10 << 2) | 2, 31]),
                    bytes([0x4D, 6, (9 << 2) | 3, 31])]:
            backend = FakeBackend(mpy=bad)
            resp = self.build(request_for("fastcode", FASTCODE_C),
                              backend=backend)
            self.assertFalse(resp["success"], f"accepted header {bad!r}")
            self.assertEqual(resp["artifacts"], {})
            self.assertIn("bad artifact", resp["diagnostics"][0]["message"])

    def test_missing_artifact_fails(self):
        backend = FakeBackend(mpy=None)  # exit 0 but writes nothing
        resp = self.build(request_for("fastcode", FASTCODE_C), backend=backend)
        self.assertFalse(resp["success"])
        self.assertIn("produced no fastcode.mpy",
                      resp["diagnostics"][0]["message"])

    def test_multi_module(self):
        backend = FakeBackend()
        req = {"arch": "xtensawin", "modules": [
            {"name": "alpha", "sources": {"native/alpha.c": "int a;"}},
            {"name": "beta", "sources": {"native/beta.c": "int b;",
                                         "native/shared.h": "#define S 1"}},
        ]}
        resp = self.build(req, backend=backend)
        self.assertTrue(resp["success"])
        self.assertEqual(sorted(backend.calls), ["alpha", "beta"])
        self.assertEqual(sorted(resp["artifacts"]), ["alpha.mpy", "beta.mpy"])
        self.assertIn("=== alpha ===", resp["rawOutput"])
        self.assertIn("=== beta ===", resp["rawOutput"])

    def test_one_module_failing_fails_request(self):
        outputs = {"alpha": (0, OK_OUTPUT), "beta": (2, UNDEF_OUTPUT)}

        def backend(mod_name, work_root):
            rc, out = outputs[mod_name]
            if rc == 0:
                with open(os.path.join(work_root, mod_name,
                                       f"{mod_name}.mpy"), "wb") as f:
                    f.write(GOOD_MPY)
            return rc, out

        req = {"arch": "xtensawin", "modules": [
            {"name": "alpha", "sources": {"native/alpha.c": ""}},
            {"name": "beta", "sources": {"native/beta.c": ""}},
        ]}
        resp = self.build(req, backend=backend)
        self.assertFalse(resp["success"])
        self.assertEqual(resp["artifacts"], {})  # no partial artifacts
        self.assertTrue(any("undefined symbol" in d["message"]
                            for d in resp["diagnostics"]))


# --- diagnostics parsing (real captured compiler output) ---------------------------

class TestDiagnostics(TempCacheMixin, unittest.TestCase):
    def test_gcc_syntax_errors(self):
        backend = FakeBackend(returncode=2, output=SYNERR_OUTPUT)
        resp = self.build(request_for("synerr", "broken"), backend=backend)
        self.assertFalse(resp["success"])
        errors = [d for d in resp["diagnostics"] if d["severity"] == "error"]
        self.assertEqual(len(errors), 3)
        first = errors[0]
        self.assertEqual(first["file"], "native/synerr.c")
        self.assertEqual(first["line"], 5)
        self.assertEqual(first["column"], 5)
        self.assertIn("expected ',' or ';'", first["message"])
        self.assertEqual(errors[1]["line"], 4)
        self.assertEqual(errors[1]["column"], 14)

    def test_raw_output_paths_scrubbed(self):
        backend = FakeBackend(returncode=2, output=SYNERR_OUTPUT)
        resp = self.build(request_for("synerr", "broken"), backend=backend)
        self.assertNotIn("/mpy/", resp["rawOutput"])
        self.assertNotIn("/work/", resp["rawOutput"])
        self.assertIn("micropython/py/dynruntime.mk", resp["rawOutput"])

    def test_container_workdir_prefix_scrubbed(self):
        output = "CC /work/foo/foo.c\n/work/foo/foo.c:3:1: error: boom\n"
        backend = FakeBackend(returncode=1, output=output)
        resp = self.build(request_for("foo", "x"), backend=backend)
        self.assertNotIn("/work/", resp["rawOutput"])
        diag = resp["diagnostics"][0]
        self.assertEqual(diag["file"], "native/foo.c")
        self.assertEqual(diag["line"], 3)

    def test_header_diagnostics_map_to_native_path(self):
        output = "CC foo.c\nhelper.h:2:5: warning: something odd\n"
        backend = FakeBackend(output=output)
        resp = self.build(request_for("foo", "x",
                                      extra={"native/helper.h": "y"}),
                          backend=backend)
        warn = [d for d in resp["diagnostics"] if d["severity"] == "warning"]
        self.assertEqual(warn[0]["file"], "native/helper.h")
        self.assertEqual(warn[0]["line"], 2)
        self.assertEqual(warn[0]["column"], 5)

    def test_mpy_ld_link_error(self):
        backend = FakeBackend(returncode=2, output=UNDEF_OUTPUT)
        resp = self.build(request_for("undef", "x"), backend=backend)
        self.assertFalse(resp["success"])
        link = [d for d in resp["diagnostics"] if "LinkError" in d["message"]]
        self.assertEqual(len(link), 1)
        self.assertIsNone(link[0]["file"])
        self.assertIn("undefined symbol: nonexistent_symbol",
                      link[0]["message"])

    def test_failure_without_parsable_diags_gets_generic_one(self):
        backend = FakeBackend(returncode=2, output="make: something exploded\n")
        resp = self.build(request_for("foo", "x"), backend=backend)
        self.assertFalse(resp["success"])
        self.assertTrue(any("build failed (exit 2)" in d["message"]
                            for d in resp["diagnostics"]))


# --- cache -------------------------------------------------------------------------

class TestCache(TempCacheMixin, unittest.TestCase):
    def test_hit_skips_backend(self):
        req = request_for("fastcode", FASTCODE_C)
        backend = FakeBackend()
        first = self.build(req, backend=backend)
        second = self.build(req, backend=backend)
        self.assertEqual(len(backend.calls), 1)
        self.assertEqual(first, second)

    def test_source_change_invalidates(self):
        backend = FakeBackend()
        self.build(request_for("fastcode", FASTCODE_C), backend=backend)
        self.build(request_for("fastcode", FASTCODE_C + "// v2\n"),
                   backend=backend)
        self.assertEqual(len(backend.calls), 2)

    def test_toolchain_change_invalidates(self):
        backend = FakeBackend()
        req = request_for("fastcode", FASTCODE_C)
        self.build(req, backend=backend)
        original = bn.TOOLCHAIN_ID
        bn.TOOLCHAIN_ID = "idf-v9.9.9+test"
        try:
            self.build(req, backend=backend)
        finally:
            bn.TOOLCHAIN_ID = original
        self.assertEqual(len(backend.calls), 2)

    def test_no_cache_bypasses_lookup(self):
        backend = FakeBackend()
        req = request_for("fastcode", FASTCODE_C)
        self.build(req, backend=backend)
        self.build(req, backend=backend, use_cache=False)
        self.assertEqual(len(backend.calls), 2)

    def test_hash_independent_of_ordering(self):
        mods_a = [{"name": "a", "sources": {"native/a.c": "1", "native/z.h": "2"}},
                  {"name": "b", "sources": {"native/b.c": "3"}}]
        mods_b = [{"name": "b", "sources": {"native/b.c": "3"}},
                  {"name": "a", "sources": {"native/z.h": "2", "native/a.c": "1"}}]
        self.assertEqual(bn.request_hash(mods_a), bn.request_hash(mods_b))

    def test_failed_builds_not_cached(self):
        backend = FakeBackend(returncode=2, output=SYNERR_OUTPUT)
        req = request_for("synerr", "broken")
        self.build(req, backend=backend)
        self.build(req, backend=backend)
        self.assertEqual(len(backend.calls), 2)


# --- timeouts ----------------------------------------------------------------------

class TestTimeout(TempCacheMixin, unittest.TestCase):
    def test_backend_timeout_becomes_diagnostic(self):
        def backend(mod_name, work_root):
            raise bn.BuildTimeout("CC hang.c\n")

        resp = self.build(request_for("hang", "while(1);"), backend=backend)
        self.assertFalse(resp["success"])
        self.assertTrue(any("timed out" in d["message"]
                            for d in resp["diagnostics"]))
        self.assertIn("CC hang.c", resp["rawOutput"])
        # infra failures are not cached
        backend2 = FakeBackend()
        self.build(request_for("hang", "while(1);"), backend=backend2)
        self.assertEqual(len(backend2.calls), 1)

    def test_docker_backend_kills_container_on_timeout(self):
        calls = []
        real_run = bn.subprocess.run

        def fake_run(cmd, **kwargs):
            calls.append(list(cmd))
            if cmd[:2] == ["docker", "run"]:
                raise subprocess.TimeoutExpired(cmd, 1, output="partial out")
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

        bn.subprocess.run = fake_run
        try:
            backend = bn.DockerBackend(timeout=1)
            with self.assertRaises(bn.BuildTimeout) as ctx:
                backend("hang", "/nonexistent-work-root")
        finally:
            bn.subprocess.run = real_run
        self.assertEqual(ctx.exception.output, "partial out")
        run_cmd = calls[0]
        container = run_cmd[run_cmd.index("--name") + 1]
        self.assertIn(["docker", "rm", "-f", container], calls)

    def test_docker_missing_is_backend_unavailable(self):
        real_run = bn.subprocess.run

        def fake_run(cmd, **kwargs):
            raise FileNotFoundError("docker")

        bn.subprocess.run = fake_run
        try:
            resp = self.build(request_for("foo", "x"),
                              backend=bn.DockerBackend())
        finally:
            bn.subprocess.run = real_run
        self.assertFalse(resp["success"])
        self.assertTrue(any("backend unavailable" in d["message"]
                            for d in resp["diagnostics"]))


# --- docker run command shape -------------------------------------------------------

class TestDockerCommand(unittest.TestCase):
    def test_sandbox_flags_and_no_shell_interpolation(self):
        captured = {}
        real_run = bn.subprocess.run

        def fake_run(cmd, **kwargs):
            captured["cmd"] = list(cmd)
            return subprocess.CompletedProcess(
                cmd, 0, stdout=bn.OUTPUT_SENTINEL + "\nok\n", stderr="")

        bn.subprocess.run = fake_run
        try:
            rc, out = bn.DockerBackend()("fastcode", "/tmp/natmod-x")
        finally:
            bn.subprocess.run = real_run
        cmd = captured["cmd"]
        self.assertEqual(rc, 0)
        self.assertEqual(out, "ok\n")  # entrypoint banner stripped
        self.assertEqual(cmd[:3], ["docker", "run", "--rm"])
        for flag in ["--network=none", "--cpus=2", "--memory=1g",
                     "--pids-limit=256", "--read-only"]:
            self.assertIn(flag, cmd)
        self.assertIn("/tmp:rw,size=64m", cmd)
        self.assertIn(f"{bn.MICROPYTHON_DIR}:/mpy:ro", cmd)
        self.assertIn("/tmp/natmod-x:/work", cmd)
        self.assertIn("/work/fastcode", cmd)
        self.assertIn(f"{os.getuid()}:{os.getgid()}", cmd)
        self.assertIn(bn.DOCKER_IMAGE, cmd)
        # fixed bash command: user data never reaches a shell string
        self.assertEqual(cmd[-3:], ["bash", "-lc",
                                    f"echo {bn.OUTPUT_SENTINEL}; make -j2 2>&1"])


# --- CLI ---------------------------------------------------------------------------

class TestCLI(unittest.TestCase):
    def test_malformed_request_json(self):
        with tempfile.TemporaryDirectory() as tmp:
            req_path = os.path.join(tmp, "request.json")
            out_path = os.path.join(tmp, "response.json")
            with open(req_path, "w") as f:
                f.write('{"arch": "xtensawin", "modules": [oops')
            rc = bn.main(["--request", req_path, "--output", out_path])
            self.assertEqual(rc, 0)
            with open(out_path) as f:
                resp = json.load(f)
        self.assertFalse(resp["success"])
        self.assertIn("malformed request JSON",
                      resp["diagnostics"][0]["message"])
        self.assertEqual(resp["toolchain"]["id"], bn.TOOLCHAIN_ID)

    def test_stdin_stdout(self):
        request = {"arch": "riscv", "modules": []}  # rejected before docker
        old_in, old_out = sys.stdin, sys.stdout
        sys.stdin = io.StringIO(json.dumps(request))
        sys.stdout = io.StringIO()
        try:
            rc = bn.main(["--request", "-", "--output", "-"])
            output = sys.stdout.getvalue()
        finally:
            sys.stdin, sys.stdout = old_in, old_out
        self.assertEqual(rc, 0)
        resp = json.loads(output)
        self.assertFalse(resp["success"])
        self.assertIn("unsupported arch", resp["diagnostics"][0]["message"])


# --- serve.py endpoints --------------------------------------------------------------

class TestServeEndpoints(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        web_dir = os.path.abspath(os.path.join(HERE, os.pardir, "web"))
        sys.path.insert(0, web_dir)
        argv = sys.argv
        sys.argv = [argv[0]]  # serve.py reads sys.argv[1] as a port at import
        try:
            import serve
        finally:
            sys.argv = argv
        cls.serve = serve
        cls.server = http.server.ThreadingHTTPServer(
            ("127.0.0.1", 0), serve.Handler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever,
                                      daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join(timeout=5)

    def http(self, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            return resp.status, dict(resp.getheaders()), resp.read()
        finally:
            conn.close()

    def test_status_endpoint(self):
        # pre-seed the probe cache so the test never shells out to docker
        import time as _time
        self.serve._docker_probe["at"] = _time.monotonic()
        self.serve._docker_probe["ok"] = True
        status, headers, body = self.http("GET", "/native-build/status")
        self.assertEqual(status, 200)
        self.assertEqual(headers["Content-Type"], "application/json")
        self.assertEqual(headers["Cross-Origin-Opener-Policy"], "same-origin")
        self.assertEqual(headers["Cross-Origin-Embedder-Policy"],
                         "require-corp")
        data = json.loads(body)
        self.assertTrue(data["available"])
        self.assertTrue(data["docker"])
        self.assertEqual(data["toolchain"]["id"], bn.TOOLCHAIN_ID)

    def test_compile_endpoint_calls_handle_request(self):
        canned = {"success": True, "artifacts": {"x.mpy": "QQ=="},
                  "diagnostics": [], "rawOutput": "",
                  "toolchain": bn.toolchain_info()}
        seen = {}
        original = bn.handle_request
        bn.handle_request = lambda req, **kw: (seen.update(req=req), canned)[1]
        try:
            body = json.dumps(request_for("fastcode", "x")).encode()
            status, headers, resp_body = self.http(
                "POST", "/native-build/compile", body=body,
                headers={"Content-Type": "application/json",
                         "Content-Length": str(len(body))})
        finally:
            bn.handle_request = original
        self.assertEqual(status, 200)
        self.assertEqual(headers["Content-Type"], "application/json")
        self.assertEqual(json.loads(resp_body), canned)
        self.assertEqual(seen["req"]["modules"][0]["name"], "fastcode")

    def test_compile_body_too_large_is_413(self):
        status, headers, body = self.http(
            "POST", "/native-build/compile", body=None,
            headers={"Content-Length": str(3 * 1024 * 1024)})
        self.assertEqual(status, 413)
        data = json.loads(body)
        self.assertFalse(data["success"])
        self.assertIn("too large", data["diagnostics"][0]["message"])

    def test_compile_malformed_json(self):
        body = b'{"nope'
        status, _, resp_body = self.http(
            "POST", "/native-build/compile", body=body,
            headers={"Content-Length": str(len(body))})
        self.assertEqual(status, 200)
        data = json.loads(resp_body)
        self.assertFalse(data["success"])
        self.assertIn("malformed request JSON",
                      data["diagnostics"][0]["message"])

    def test_post_elsewhere_is_501(self):
        status, _, _ = self.http("POST", "/somewhere",
                                 headers={"Content-Length": "0"})
        self.assertEqual(status, 501)


# --- prebuild_demos ------------------------------------------------------------------

class TestPrebuildDemos(unittest.TestCase):
    def run_prebuild(self, demos, response=None):
        """demos: {demo_id: {filename: text}} materialized under a fake
        livecoding dir; handle_request is stubbed out."""
        import prebuild_demos as pd
        tmp = tempfile.mkdtemp(prefix="prebuild-")
        self.addCleanup(shutil.rmtree, tmp, True)
        live_dir = os.path.join(tmp, "live")
        out_dir = os.path.join(tmp, "out")
        os.makedirs(live_dir)
        for demo_id, files in demos.items():
            native = os.path.join(live_dir, demo_id, "native")
            os.makedirs(native)
            for fname, text in files.items():
                with open(os.path.join(native, fname), "w") as f:
                    f.write(text)
        requests_seen = []

        def fake_handle(request, **kw):
            requests_seen.append(request)
            if response is not None:
                return response
            return {"success": True, "artifacts": {}, "diagnostics": [],
                    "rawOutput": "", "toolchain": bn.toolchain_info()}

        old = (pd.LIVECODING_DIR, pd.OUT_DIR, bn.handle_request)
        pd.LIVECODING_DIR, pd.OUT_DIR = live_dir, out_dir
        bn.handle_request = fake_handle
        old_stdout, sys.stdout = sys.stdout, io.StringIO()
        old_stderr, sys.stderr = sys.stderr, io.StringIO()
        try:
            rc = pd.main()
            mapping = json.loads(sys.stdout.getvalue())
        finally:
            sys.stdout, sys.stderr = old_stdout, old_stderr
            pd.LIVECODING_DIR, pd.OUT_DIR, bn.handle_request = old
        return rc, mapping, out_dir, requests_seen

    def test_no_demos_is_fine(self):
        rc, mapping, out_dir, seen = self.run_prebuild({})
        self.assertEqual(rc, 0)
        self.assertEqual(mapping, {})
        self.assertEqual(seen, [])
        self.assertFalse(os.path.isdir(out_dir))

    def test_demo_compiles_to_hash_named_response(self):
        demos = {"plasma": {"blend.c": "int b;", "shared.h": "#define S 1"}}
        rc, mapping, out_dir, seen = self.run_prebuild(demos)
        self.assertEqual(rc, 0)
        self.assertEqual(list(mapping), ["plasma"])
        # the request has one module per .c with headers shared in
        req = seen[0]
        self.assertEqual(req["arch"], "xtensawin")
        self.assertEqual(req["modules"][0]["name"], "blend")
        self.assertEqual(sorted(req["modules"][0]["sources"]),
                         ["native/blend.c", "native/shared.h"])
        # the file name is the canonical request hash
        modules, errors = bn.validate_request(req)
        self.assertEqual(errors, [])
        self.assertEqual(mapping["plasma"], bn.request_hash(modules))
        path = os.path.join(out_dir, mapping["plasma"] + ".json")
        with open(path) as f:
            self.assertTrue(json.load(f)["success"])

    def test_failed_demo_build_exits_nonzero(self):
        failure = {"success": False, "artifacts": {}, "rawOutput": "",
                   "diagnostics": [bn.make_diag("boom")],
                   "toolchain": bn.toolchain_info()}
        rc, mapping, out_dir, _ = self.run_prebuild(
            {"plasma": {"blend.c": "int b;"}}, response=failure)
        self.assertEqual(rc, 1)
        self.assertEqual(mapping, {})
        self.assertFalse(os.path.isdir(out_dir))


# --- integration: real docker builds -------------------------------------------------

@unittest.skipUnless(RUN_DOCKER_TESTS, "set RUN_DOCKER_TESTS=1 to run")
class TestDockerIntegration(TempCacheMixin, unittest.TestCase):
    def docker_build(self, request, use_cache=True):
        return bn.handle_request(request, use_cache=use_cache,
                                 backend=bn.DockerBackend(),
                                 cache_root=self.cache_root)

    def test_real_build_header_and_determinism(self):
        req = request_for("fastcode", FASTCODE_C)
        first = self.docker_build(req)
        self.assertTrue(first["success"], first["rawOutput"])
        data = base64.b64decode(first["artifacts"]["fastcode.mpy"])
        # M / version 6 / (arch 10 << 2) | sub-version 3
        self.assertEqual(data[0:1], b"M")
        self.assertEqual(data[1], 6)
        self.assertEqual(data[2], (10 << 2) | 3)
        self.assertNotIn("/work/", first["rawOutput"])
        self.assertNotIn("/mpy/", first["rawOutput"])
        # bypass the cache: a genuinely fresh compile must be byte-identical
        second = self.docker_build(req, use_cache=False)
        self.assertTrue(second["success"], second["rawOutput"])
        self.assertEqual(first["artifacts"]["fastcode.mpy"],
                         second["artifacts"]["fastcode.mpy"])

    def test_real_syntax_error(self):
        broken = FASTCODE_C.replace("mp_int_t a = mp_obj_get_int(a_obj);",
                                    "mp_int_t a = mp_obj_get_int(a_obj)")
        resp = self.docker_build(request_for("broken", broken))
        self.assertFalse(resp["success"])
        errors = [d for d in resp["diagnostics"]
                  if d["severity"] == "error" and d["file"] == "native/broken.c"]
        self.assertTrue(errors, resp["rawOutput"])
        self.assertIsInstance(errors[0]["line"], int)
        self.assertIsInstance(errors[0]["column"], int)

    def test_real_undefined_symbol(self):
        source = FASTCODE_C.replace(
            "return mp_obj_new_int(a + b);",
            "extern int nonexistent_symbol(int);\n"
            "    return mp_obj_new_int(nonexistent_symbol(a + b));")
        resp = self.docker_build(request_for("undef", source))
        self.assertFalse(resp["success"])
        link = [d for d in resp["diagnostics"]
                if d["file"] is None and "undefined symbol" in d["message"]]
        self.assertTrue(link, resp["rawOutput"])
        self.assertIn("nonexistent_symbol", link[0]["message"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
