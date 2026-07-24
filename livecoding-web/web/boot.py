# Playground bootstrap, run once inside Pyodide by sim-worker.js (after the
# badge tree is unpacked to /badge and the `chost` JS module is registered).
#
# This is the browser equivalent of the official sim's run.py: it arranges
# sys.path so the fakes shadow the stdlib, performs the same `time` reload
# dance, installs the MicroPython-only sys.print_exception, then boots the
# REAL badge OS (system.scheduler + system.eventbus from emfcamp firmware,
# unmodified) with the live-coded app as the only foreground app.
#
# It also owns the live-editing machinery:
#   swap_app(src)  compile+instantiate the edited source; if healthy, migrate
#                  scalar state from the running instance and swap it in via
#                  the scheduler's own start/stop events. If broken, report
#                  the error and leave the old app running (tixy.land rule:
#                  never interrupt the picture).
#   reset_app()    fresh instance, no state carry-over.
#
# Errors -- both swap failures and runtime crashes the scheduler catches --
# are routed to chost.appError() with their accepted app generation so the
# editor can pin a diagnostic without blaming a newer program.

import importlib
import json
import sys
import traceback

import chost

LIVE_FILE = "/live/app.py"
_LIVE_GENERATION_ATTR = "__live_generation__"
_MISSING = object()
_APP_INSTANCE_DICT = None

# These are the firmware catch blocks that stop an app after reporting its
# exception. Other firmware and user code also calls sys.print_exception for
# handled errors, so the wrapper below must not treat every call as a crash.
_APP_CRASH_CATCHERS = {
    ("system.eventbus", "run"),
    ("system.scheduler", "app_wrapper"),
    ("system.scheduler", "_render_task"),
}

# --- sys.path + time shadowing (mirrors sim/run.py) -------------------------

sys.modules.setdefault("_time", __import__("time"))

import _time  # the untouched stdlib clock — badge pacing times real work with it

# Fakes shadow the stdlib (time, gc), modules is the real firmware.
sys.path = ["/badge/fakes", "/badge/modules", "/badge/modules/lib"] + [
    p for p in sys.path if not p.startswith("/badge/")
]

# importlib.reload() re-finds the module spec through sys.meta_path, so the
# sys.path-based finder must come before BuiltinImporter or reload(time) just
# re-initialises the C module. Reorder rather than replace (upstream run.py
# replaces the whole list, which would break Pyodide's JS finder).
from importlib.machinery import PathFinder

if PathFinder in sys.meta_path:
    sys.meta_path.remove(PathFinder)
    sys.meta_path.insert(0, PathFinder)
importlib.invalidate_caches()

import time

importlib.reload(time)  # exec fakes/time.py into the stdlib module (adds ticks_*)
sys.modules["time"] = time
assert hasattr(time, "ticks_us"), "fakes/time.py did not shadow the stdlib"

import os

os.makedirs("/flash", exist_ok=True)
os.makedirs("/live", exist_ok=True)

# Multi-file projects: extra modules are written to /live and imported from
# there. Appended (not prepended) so a user module can never shadow the badge
# firmware or the fakes.
if "/live" not in sys.path:
    sys.path.append("/live")

# --- multi-file bundles -------------------------------------------------------
# The editor sends a whole project as ONE string (see web/src/files.js): either
# plain app.py source, or a JSON envelope {"__tlp_files__": 1, "files": {...}}.

_BUNDLE_MAGIC = '{"__tlp_files__"'
_MAIN_FILE = "app.py"


def _parse_bundle(src):
    """Bundle string -> {filename: text}, mirroring files.js parseBundle."""
    if not src.startswith(_BUNDLE_MAGIC):
        return {_MAIN_FILE: src}
    try:
        parsed = json.loads(src)
        files = parsed.get("files")
        if not isinstance(files, dict):
            return {_MAIN_FILE: src}
        out = {n: t for n, t in files.items() if isinstance(t, str)}
        out.setdefault(_MAIN_FILE, "")
        return out
    except ValueError:
        return {_MAIN_FILE: src}


def _c_module_stub(name):
    return (
        "raise ImportError(\n"
        "    %r\n"
        ")\n"
        % (
            name
            + " is a C module (native/"
            + name
            + ".c). The browser preview can't run"
            " ESP32-S3 native code; add a "
            + name
            + ".py fallback with the same"
            " functions to preview it here, or flash the app to a real badge."
        )
    )


def _sync_live_files(files):
    """Write a project's importable modules under /live and drop the rest.

    C modules (native/<m>.c) aren't runnable here: unless the project carries
    a <m>.py fallback, an explanatory ImportError stub takes their place.
    Previously-written modules that vanished from the project are deleted so
    imports can't silently resolve against a stale file.
    """
    keep = {_MAIN_FILE}  # app.py is written separately, on commit
    for name, text in files.items():
        if name == _MAIN_FILE or not name.endswith(".py") or "/" in name:
            continue
        keep.add(name)
        with open("/live/" + name, "w") as f:
            f.write(text)
    for name, _ in files.items():
        if name.startswith("native/") and name.endswith(".c"):
            mod = name[len("native/") : -len(".c")]
            stub = mod + ".py"
            if stub not in keep:
                keep.add(stub)
                with open("/live/" + stub, "w") as f:
                    f.write(_c_module_stub(mod))
    for existing in os.listdir("/live"):
        if existing.endswith(".py") and existing not in keep:
            try:
                os.remove("/live/" + existing)
            except OSError:
                pass


def _purge_live_modules():
    """Forget every module imported from /live so the next import re-reads the
    freshly written files. Module-level state resets on each edit, exactly like
    app.py's own globals."""
    for name in list(sys.modules):
        mod = sys.modules[name]
        file = getattr(mod, "__file__", None)
        if isinstance(file, str) and file.startswith("/live/") and file != LIVE_FILE:
            del sys.modules[name]


import re as _re

_C_EXPORT_RE = _re.compile(r"mp_store_global\(\s*MP_QSTR_([A-Za-z0-9_]+)")


def _check_fallback_parity(files):
    """The preview runs <mod>.py while the badge runs the compiled C, so the
    two can drift apart silently. The editor owns the part of that risk a
    machine can check: compare the names the C module exports against what
    the fallback actually defines, and call out both directions of drift.
    (Behavioural equality still needs the C executed — that's what the
    wasm32 backend in the toolchain is reserved for.) Returns the warning
    strings; they are also printed so they land in the console panel."""
    warnings = []
    for name, text in files.items():
        m = _re.match(r"native/([A-Za-z0-9_]+)\.c$", name)
        if not m:
            continue
        mod_name = m.group(1)
        if mod_name + ".py" not in files:
            continue  # no fallback: the ImportError stub already explains
        c_exports = set(_C_EXPORT_RE.findall(text))
        if not c_exports:
            continue
        try:
            module = __import__(mod_name)
        except Exception:
            continue  # a broken fallback surfaces through the app's own import
        py_names = {n for n in dir(module) if not n.startswith("_")}
        missing = sorted(c_exports - py_names)
        extra = sorted(py_names - c_exports)
        if missing:
            warnings.append(
                f"[fallback] {mod_name}.py is missing {', '.join(missing)} "
                f"(exported by native/{mod_name}.c): the badge will have "
                f"{'them' if len(missing) > 1 else 'it'} - this preview won't"
            )
        if extra:
            warnings.append(
                f"[fallback] {mod_name}.py defines {', '.join(extra)} that "
                f"native/{mod_name}.c doesn't export: works in this preview, "
                f"AttributeError on the badge"
            )
    for warning in warnings:
        print(warning, file=sys.stderr)
    return warnings


def _instance_generation(instance):
    """Return an instance's live generation without invoking user hooks."""
    if instance is _MISSING or _APP_INSTANCE_DICT is None:
        return _MISSING
    try:
        namespace = _APP_INSTANCE_DICT.__get__(instance, type(instance))
        return namespace.get(_LIVE_GENERATION_ATTR, _MISSING)
    except (AttributeError, TypeError):
        return _MISSING


def _set_instance_generation(instance, generation):
    """Attach internal ownership metadata without invoking user hooks."""
    namespace = _APP_INSTANCE_DICT.__get__(instance, type(instance))
    namespace[_LIVE_GENERATION_ATTR] = generation


def _live_project_file(filename):
    """Map a traceback filename to the project file the editor shows, or None.
    Stub modules (generated for C modules without a fallback) are not project
    files, so their frames don't steal attribution from the import line."""
    if filename == LIVE_FILE:
        return "app.py"
    if isinstance(filename, str) and filename.startswith("/live/"):
        name = filename[len("/live/") :]
        if name in _state.get("files", ()):
            return name
    return None


def _traceback_details(exc):
    """Find the deepest live line/file and the explicitly owning generation."""
    line = None
    file = None
    owner_generation = _MISSING
    file_generation = _MISSING
    tb = exc.__traceback__
    while tb is not None:
        frame = tb.tb_frame

        # Scheduler/eventbus frames call the owner `app`; inherited methods and
        # imported component handlers normally expose it as `self`. Prefer this
        # explicit owner over a module-global fallback: it remains correct when
        # a late exception belongs to an app generation that has been replaced.
        if owner_generation is _MISSING:
            for name in ("app", "self"):
                candidate = _instance_generation(frame.f_locals.get(name, _MISSING))
                if candidate is not _MISSING:
                    owner_generation = candidate
                    break

        project_file = _live_project_file(frame.f_code.co_filename)
        if project_file is not None:
            # Tracebacks run outermost to innermost, so the last matching frame
            # is the most useful line in the user's source.
            line = tb.tb_lineno
            file = project_file
            if frame.f_code.co_filename == LIVE_FILE:
                candidate = frame.f_globals.get(_LIVE_GENERATION_ATTR, _MISSING)
                if candidate is not _MISSING:
                    file_generation = candidate
        tb = tb.tb_next

    generation = (
        owner_generation
        if owner_generation is not _MISSING
        else file_generation
    )
    if generation is _MISSING:
        generation = None
    return line, file, generation


def _is_owned_app_crash(exc):
    """Whether a firmware app-crash catch block owns this exception."""
    tb = exc.__traceback__
    while tb is not None:
        frame = tb.tb_frame
        catcher = (frame.f_globals.get("__name__"), frame.f_code.co_name)
        if catcher in _APP_CRASH_CATCHERS:
            app = frame.f_locals.get("app", _MISSING)
            if _instance_generation(app) is not _MISSING:
                return True
        tb = tb.tb_next
    return False


def _report(kind, exc):
    """Send an exception to the editor with the line number of the deepest
    frame that lives in one of the project's files, which file that was,
    and that app's generation."""
    line, file, generation = _traceback_details(exc)
    if line is None and isinstance(exc, SyntaxError):
        syntax_file = _live_project_file(exc.filename)
        if syntax_file is not None:
            line = exc.lineno
            file = syntax_file
    message = "".join(traceback.format_exception_only(exc)).strip()
    chost.appError(
        json.dumps(
            {
                "kind": kind,
                "message": message,
                "line": line,
                "file": file,
                "generation": generation,
            }
        )
    )
    print(f"[{kind}] {message}", file=sys.stderr)


def _print_exception(exc, file=None):
    # MicroPython-compatible console output. Only the scheduler/eventbus catch
    # paths above mean that this handled exception is an app runtime crash.
    traceback.print_exception(exc, file=file or sys.stderr)
    if _is_owned_app_crash(exc):
        _report("crash", exc)


sys.print_exception = _print_exception

# --- boot the badge OS -------------------------------------------------------

import asyncio

# The scheduler package must be imported before anything that pulls in
# system.eventbus (eventbus <-> scheduler are circular; firmware main.py
# resolves the cycle by importing the scheduler first).
from system.scheduler import scheduler
from system.scheduler.events import RequestStartAppEvent, RequestStopAppEvent
from system.capabilities.utils import get_manifest_from_compact_app_format
from system.eventbus import eventbus
from events.input import BUTTON_TYPES, ButtonDownEvent, ButtonUpEvent

scheduler.a11y_handler = None  # no espeak in a browser; keeps draw loop quiet

# --- badge pace: run as slow as the real hardware ----------------------------
# A desktop is orders of magnitude faster than the badge's ESP32-S3, so the
# unthrottled emulator can't answer "will this be smooth on hardware?". This
# replaces app.App.run with a copy that (a) reports where each frame's time
# really went and (b) sleeps whatever extra time chost computes the badge
# would have needed (chost.paceWait — model + calibration constants live in
# sim-worker.js; it returns 0 when pacing is off, making this a faithful
# transcription of the firmware loop). The firmware file itself stays
# unmodified; an app that overrides run() keeps its own loop, unpaced.

import app as _appmod

_APP_INSTANCE_DICT = _appmod.App.__dict__["__dict__"]


async def _paced_run(self, render_update):
    last_time = time.ticks_ms()
    while True:
        frame_t0 = _time.perf_counter()
        chost.frameReset()
        cur_time = time.ticks_ms()
        delta_ticks = time.ticks_diff(cur_time, last_time)
        r = self.update(delta_ticks)
        chost.noteUpdate(_time.perf_counter() - frame_t0)
        if r is not False:
            # The scheduler's render task draws + renders during this await;
            # by the time it returns, this frame's draw/render times are in.
            await render_update()
        else:
            await asyncio.sleep(0.05)
        last_time = cur_time
        wait = float(chost.paceWait(_time.perf_counter() - frame_t0))
        if wait > 0:
            await asyncio.sleep(wait)


_appmod.App.run = _paced_run

# Physical buttons A..F (top, clockwise) -> logical System buttons, same
# mapping as modules/frontboards/twentyfour.py.
_BUTTON_ORDER = ("UP", "RIGHT", "CONFIRM", "DOWN", "LEFT", "CANCEL")


async def _input_pump():
    """Poll the JS-owned button bitmask and turn edges into the same
    ButtonDown/ButtonUp events the 2024 frontboard emits on hardware."""
    prev = 0
    while True:
        bits = int(chost.buttons())
        changed = bits ^ prev
        if changed:
            for i, name in enumerate(_BUTTON_ORDER):
                if changed & (1 << i):
                    ev = (ButtonDownEvent if bits & (1 << i) else ButtonUpEvent)(
                        button=BUTTON_TYPES[name]
                    )
                    eventbus.emit(ev)
            prev = bits
        await asyncio.sleep(0.03)


_state = {
    "app": None,
    "src": None,  # the accepted project bundle (see _parse_bundle)
    "files": set(),  # project file names of the bundle being run/probed
    "parity_warnings": [],  # fallback-vs-C surface drift (see _check_fallback_parity)
    "task": None,
    "input_task": None,
}


def _instantiate(src, generation=None):
    ns = {
        "__name__": "__live__",
        "__file__": LIVE_FILE,
        _LIVE_GENERATION_ATTR: generation,
    }
    code = compile(src, LIVE_FILE, "exec")
    exec(code, ns)
    # This is internal ownership metadata, not part of the user module's API.
    # Restore it if source happened to assign/delete the same obscure name.
    ns[_LIVE_GENERATION_ATTR] = generation
    cls = ns.get("__app_export__")
    if cls is None:
        import app as _appmod

        for v in ns.values():
            if (
                isinstance(v, type)
                and issubclass(v, _appmod.App)
                and v is not _appmod.App
            ):
                cls = v
    if cls is None:
        raise RuntimeError("No __app_export__ (or app.App subclass) found")
    # Decide the constructor arity by inspection instead of try/except
    # TypeError: a TypeError raised INSIDE __init__ must not trigger a second
    # __init__ run (which would double-register Buttons handlers).
    import inspect

    try:
        params = inspect.signature(cls.__init__).parameters
        takes_config = "config" in params or any(
            p.kind is inspect.Parameter.VAR_KEYWORD for p in params.values()
        )
    except (TypeError, ValueError):
        takes_config = False
    inst = cls(config=None) if takes_config else cls()
    _set_instance_generation(inst, generation)

    # Time draw() for the badge-pace model (update() is timed in _paced_run,
    # the wasm render in fakes/_sim.py). Instance-level so _carry_state's
    # scalar heuristic never sees it and a class overriding draw still works.
    orig_draw = inst.draw

    def _timed_draw(dctx):
        t0 = _time.perf_counter()
        try:
            return orig_draw(dctx)
        finally:
            chost.noteDraw(_time.perf_counter() - t0)

    inst.draw = _timed_draw
    return inst


_CARRY_TYPES = (int, float, bool, str)


def _carry_state(old, new):
    """Migrate evolving scalar state (t, mode, speed, ...) from the running
    instance so an edit changes behaviour without restarting the animation.
    Containers are NOT copied: they are usually derived from module constants
    the edit may have just changed. An app can override the heuristic by
    defining __live_state__ = ("attr", ...)."""
    old_state = _APP_INSTANCE_DICT.__get__(old, type(old))
    new_state = _APP_INSTANCE_DICT.__get__(new, type(new))
    names = getattr(new, "__live_state__", None)
    if names is None:
        names = [
            k
            for k, v in old_state.items()
            if k in new_state
            and isinstance(v, _CARRY_TYPES)
            and isinstance(new_state[k], _CARRY_TYPES)
        ]
    for k in names:
        # Generation identifies the new instance; carrying the old marker here
        # would make late crashes indistinguishable from current ones.
        if k == _LIVE_GENERATION_ATTR:
            continue
        if k in old_state:
            try:
                new_state[k] = old_state[k]
            except Exception:
                pass


def _handler_owners():
    """Return every object that currently owns event-bus handlers."""
    return set(eventbus.handlers) | set(eventbus.async_handlers)


def _discard_new_handlers(previous):
    """Undo registrations made by a candidate that did not survive probing.

    A constructor can register handlers and then raise before `_instantiate`
    returns, so keeping only a `new is not None` cleanup guard leaks that
    half-constructed instance into later swaps.
    """
    for owner in _handler_owners() - previous:
        eventbus.deregister(owner)


def _tasks():
    scheduler_task = _state.get("task")
    if scheduler_task is None:
        return set()
    return set(asyncio.all_tasks(scheduler_task.get_loop()))


def _discard_new_tasks(previous):
    """Cancel tasks spawned by a constructor/probe that was rejected."""
    for task in _tasks() - previous:
        task.cancel()


def _queue_snapshot():
    queue = eventbus.event_queue
    return list(queue._queue), queue._jncnt


def _restore_queue(snapshot):
    queued, joined = snapshot
    queue = eventbus.event_queue
    queue._queue[:] = queued
    queue._jncnt = joined
    queue._upd_jnevt(0)


def _instantiate_candidate(src, queue_before, generation=None):
    """Instantiate without letting constructor events escape before commit.

    Successful constructor events are returned for replay once the candidate
    is accepted. On failure the queue is simply restored.
    """
    queued, _ = queue_before
    try:
        instance = _instantiate(src, generation)
        events = list(eventbus.event_queue._queue[len(queued) :])
        return instance, events
    finally:
        _restore_queue(queue_before)


def _probe(app_instance):
    """Run one hidden update+draw against a throwaway drawlist so runtime
    errors (not just syntax errors) reject a swap BEFORE the old app is
    stopped. The probe never touches the screen; LED writes it causes are
    rolled back (update() in some demos drives the ring directly)."""
    import ctx as _ctx
    import _sim as _simmod

    sim = _simmod._sim
    led_buf, led_now = list(sim.led_state_buf), list(sim.led_state)
    queue_before = _queue_snapshot()
    dctx = _ctx._wasm.ctx_new_drawlist(240, 240)
    try:
        app_instance.update(0)
        app_instance.draw(_ctx.Context(dctx))
        queued, _ = queue_before
        # The accepted instance keeps mutations made by its probe (for example
        # a one-shot `self.fg = True` flag), so its corresponding one-shot
        # events must be replayed at commit rather than silently discarded.
        return list(eventbus.event_queue._queue[len(queued) :])
    finally:
        try:
            _ctx._wasm.ctx_destroy(dctx)
        finally:
            # update() commonly emits foreground/pattern events. A probe is a
            # transaction: none of those candidate-side effects may reach the
            # real scheduler, especially when the candidate is rejected.
            _restore_queue(queue_before)
            sim.led_state_buf, sim.led_state = led_buf, led_now
            # If the probe posted LED colours, put the real ones back on the page.
            chost.setLeds(
                ",".join(f"{r:.4f} {g:.4f} {b:.4f}" for (r, g, b) in led_now)
            )


def _clear_leds():
    import _sim as _simmod

    sim = _simmod._sim
    for i in range(len(sim.led_state_buf)):
        sim.led_state_buf[i] = (0.0, 0.0, 0.0)
    sim.leds_update()


def swap_app(src, carry=True, generation=None):
    """Called (synchronously, via a PyProxy) by the worker on every edit.
    `src` is a project bundle (plain app.py source, or the multi-file JSON
    envelope). Returns True if the new code took over, False if the old app
    kept running."""
    old = _state["app"]
    new = None
    previous_handlers = _handler_owners()
    previous_tasks = _tasks()
    queue_before = _queue_snapshot()
    constructor_events = []
    probe_events = []
    files = _parse_bundle(src)
    previous_files = _state["files"]
    _state["files"] = set(files)
    app_src = files[_MAIN_FILE]
    try:
        # The candidate's modules must be on disk before its app.py runs its
        # imports. If the candidate is rejected the accepted project's files
        # are restored below, so a lazy import later can't read rejected code.
        _sync_live_files(files)
        _purge_live_modules()
        new, constructor_events = _instantiate_candidate(app_src, queue_before, generation)
        if old is not None and carry:
            _carry_state(old, new)
        try:
            probe_events = _probe(new)
        except Exception:
            if old is None or not carry:
                raise
            # The carried state may be what broke it (e.g. an index carried
            # into a container the edit just shrank). Retry pristine before
            # rejecting a possibly-valid edit.
            _discard_new_handlers(previous_handlers)
            _discard_new_tasks(previous_tasks)
            new, constructor_events = _instantiate_candidate(app_src, queue_before, generation)
            probe_events = _probe(new)
        # Upstream's scheduler appends an app before parsing its compact CAP
        # manifest. Validate that same parser while the swap is still a
        # transaction, so malformed user metadata cannot stop the old app and
        # leave a half-started replacement behind.
        get_manifest_from_compact_app_format(new)
        # Keep the accepted source at LIVE_FILE so __file__, linecache and
        # tracebacks can show readable user code. reset_app uses _state["src"];
        # a rejected candidate must not replace this diagnostic copy.
        _set_instance_generation(new, generation)
        with open(LIVE_FILE, "w") as f:
            f.write(app_src)
    except Exception as e:
        _report("swap", e)
        _discard_new_handlers(previous_handlers)
        _discard_new_tasks(previous_tasks)
        if _state["src"] is not None:
            accepted = _parse_bundle(_state["src"])
            _state["files"] = set(accepted)
            _sync_live_files(accepted)
            _purge_live_modules()
        else:
            _state["files"] = previous_files
        return False

    if old is not None:
        eventbus.emit(RequestStopAppEvent(app=old))
    eventbus.emit(RequestStartAppEvent(new, foreground=True))
    # Replay one-shot candidate events only after StartApp. Foreground-required
    # handlers and RequestForegroundPush would otherwise run before the new app
    # belongs to the scheduler and be ignored.
    for event in constructor_events + probe_events:
        eventbus.emit(event)
    _state["app"] = new
    _state["src"] = src
    # C-module fallbacks: warn (console + _state, for the page/tests) when
    # the .py fallback's surface drifts from what the C module exports.
    _state["parity_warnings"] = _check_fallback_parity(files)
    if "leds" not in src:
        _clear_leds()  # incoming app never drives the ring: don't inherit glow
    return True


def reset_app(generation=None):
    """Fresh instance of the current code, no state carry-over."""
    src = _state["src"]
    if src is None:
        return False
    return swap_app(src, carry=False, generation=generation)


def boot():
    if _state["task"] is not None:
        return
    _state["task"] = asyncio.ensure_future(scheduler._main())

    def _crashed(task):
        if task.cancelled():
            return
        exc = task.exception()
        if exc is not None:
            _report("fatal", exc)

    _state["task"].add_done_callback(_crashed)
    _state["input_task"] = asyncio.ensure_future(_input_pump())


boot()
