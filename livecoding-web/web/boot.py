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
# are routed to chost.appError() as JSON {kind, message, line} so the editor
# can pin a diagnostic to the offending line.

import importlib
import json
import math
import sys
import traceback

import chost

LIVE_FILE = "/live/app.py"

# --- sys.path + time shadowing (mirrors sim/run.py) -------------------------

sys.modules.setdefault("_time", __import__("time"))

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


def _report(kind, exc):
    """Send an exception to the editor with the line number of the deepest
    frame that lives in the live-edited file."""
    line = None
    for frame in traceback.extract_tb(exc.__traceback__):
        if frame.filename == LIVE_FILE:
            line = frame.lineno
    if line is None and isinstance(exc, SyntaxError) and exc.filename == LIVE_FILE:
        line = exc.lineno
    message = "".join(traceback.format_exception_only(exc)).strip()
    chost.appError(json.dumps({"kind": kind, "message": message, "line": line}))
    print(f"[{kind}] {message}", file=sys.stderr)


def _print_exception(exc, file=None):
    # MicroPython API the scheduler/eventbus call whenever an app crashes.
    traceback.print_exception(exc, file=file or sys.stderr)
    _report("crash", exc)


sys.print_exception = _print_exception

# --- boot the badge OS -------------------------------------------------------

import asyncio

# The scheduler package must be imported before anything that pulls in
# system.eventbus (eventbus <-> scheduler are circular; firmware main.py
# resolves the cycle by importing the scheduler first).
from system.scheduler import scheduler
from system.scheduler.events import RequestStartAppEvent, RequestStopAppEvent
from system.eventbus import eventbus
from events.input import BUTTON_TYPES, ButtonDownEvent, ButtonUpEvent

scheduler.a11y_handler = None  # no espeak in a browser; keeps draw loop quiet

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


_state = {"app": None, "task": None}


def _instantiate(src):
    ns = {"__name__": "__live__", "__file__": LIVE_FILE}
    code = compile(src, LIVE_FILE, "exec")
    exec(code, ns)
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
    return cls(config=None) if takes_config else cls()


_CARRY_TYPES = (int, float, bool, str)


def _carry_state(old, new):
    """Migrate evolving scalar state (t, mode, speed, ...) from the running
    instance so an edit changes behaviour without restarting the animation.
    Containers are NOT copied: they are usually derived from module constants
    the edit may have just changed. An app can override the heuristic by
    defining __live_state__ = ("attr", ...)."""
    names = getattr(new, "__live_state__", None)
    if names is None:
        names = [
            k
            for k, v in old.__dict__.items()
            if k in new.__dict__
            and isinstance(v, _CARRY_TYPES)
            and isinstance(new.__dict__[k], _CARRY_TYPES)
        ]
    for k in names:
        if k in old.__dict__:
            try:
                new.__dict__[k] = old.__dict__[k]
            except Exception:
                pass


# --- bounded runtime trace ---------------------------------------------------

# One update + its following draw form a sample. At normal badge cadence this
# yields at most four messages per second; between samples there is no tracing
# hook installed at all. The deliberately small caps keep both tracing work and
# the JSON crossing the Python/JS bridge predictable, even for a large loop.
_TRACE_INTERVAL_S = 0.25
_TRACE_MAX_LINES = 64
_TRACE_MAX_LOCALS = 8
_TRACE_MAX_LOCAL_SCAN = 24
_TRACE_MAX_HISTORY = 6
_TRACE_MAX_LOCAL_SNAPSHOTS = 16
_TRACE_MAX_STATE = 24
_TRACE_MAX_STATE_SCAN = 64
_TRACE_MAX_STRING = 80
_TRACE_MAX_COLLECTION = 4
_JSON_SAFE_INT = 1 << 53
_REAL_MONOTONIC = time.monotonic


def _short_string(value):
    if len(value) <= _TRACE_MAX_STRING:
        return value
    return value[: _TRACE_MAX_STRING - 3] + "..."


def _compact_scalar(value):
    """Return (is_scalar, JSON-safe value), without invoking user repr hooks."""
    kind = type(value)
    if value is None or kind is bool:
        return True, value
    if kind is int:
        # JavaScript cannot represent larger integers exactly. A string is more
        # honest than silently rounding the value in JSON.parse(). Do not
        # stringify an arbitrarily huge integer on the tracing hot path.
        if -_JSON_SAFE_INT <= value <= _JSON_SAFE_INT:
            return True, value
        return True, f"<int {value.bit_length()} bits>"
    if kind is float:
        return True, value if math.isfinite(value) else str(value)
    if kind is str:
        return True, _short_string(value)
    return False, None


def _compact_value(value, depth=0):
    """Small JSON-safe view of a local. Only exact builtins are inspected.

    Avoiding repr() and subclass iteration matters here: observing a program
    must never call arbitrary application code or alter its behaviour.
    """
    scalar, compact = _compact_scalar(value)
    if scalar:
        return True, compact

    kind = type(value)
    if kind in (bytes, bytearray):
        return True, f"<{kind.__name__} {len(value)} bytes>"
    if depth >= 1:
        if kind in (list, tuple, dict, set, frozenset):
            return True, f"<{kind.__name__} {len(value)} items>"
        return False, None

    if kind in (list, tuple):
        out = []
        for item in value[:_TRACE_MAX_COLLECTION]:
            ok, child = _compact_value(item, depth + 1)
            out.append(child if ok else f"<{type(item).__name__}>")
        if len(value) > _TRACE_MAX_COLLECTION:
            out.append(f"... +{len(value) - _TRACE_MAX_COLLECTION}")
        return True, out

    if kind is dict:
        out = {}
        for i, (key, item) in enumerate(value.items()):
            if i >= _TRACE_MAX_COLLECTION:
                break
            key_ok, short_key = _compact_scalar(key)
            if not key_ok:
                short_key = f"<{type(key).__name__}>"
            child_ok, child = _compact_value(item, depth + 1)
            out[_short_string(str(short_key))] = (
                child if child_ok else f"<{type(item).__name__}>"
            )
        if len(value) > _TRACE_MAX_COLLECTION:
            out["..."] = f"+{len(value) - _TRACE_MAX_COLLECTION}"
        return True, out

    if kind in (set, frozenset):
        # Set order is intentionally unspecified, but a short preview is still
        # more useful than a potentially enormous repr.
        out = []
        for i, item in enumerate(value):
            if i >= _TRACE_MAX_COLLECTION:
                break
            ok, child = _compact_value(item, depth + 1)
            out.append(child if ok else f"<{type(item).__name__}>")
        if len(value) > _TRACE_MAX_COLLECTION:
            out.append(f"... +{len(value) - _TRACE_MAX_COLLECTION}")
        return True, out

    return False, None


def _local_snapshot(frame):
    """Return (latest locals, scalar locals, locals_were_truncated)."""
    latest = {}
    scalars = {}
    truncated = False
    local_values = frame.f_locals
    scanned = 0
    stop = False
    for names in (frame.f_code.co_varnames, frame.f_code.co_freevars):
        for name in names:
            if name in ("self", "ctx"):
                continue
            scanned += 1
            if scanned > _TRACE_MAX_LOCAL_SCAN:
                truncated = True
                stop = True
                break
            if name not in local_values:
                continue
            ok, value = _compact_value(local_values[name])
            if not ok:
                continue
            if len(latest) >= _TRACE_MAX_LOCALS:
                truncated = True
                stop = True
                break
            latest[name] = value
            scalar, scalar_value = _compact_scalar(local_values[name])
            if scalar:
                scalars[name] = scalar_value
        if stop:
            break
    return latest, scalars, truncated


def _app_state_snapshot(app_instance):
    """Scalar app attributes only; direct __dict__ access avoids descriptors."""
    state = {}
    truncated = False
    scanned = 0
    for name, value in app_instance.__dict__.items():
        scanned += 1
        if scanned > _TRACE_MAX_STATE_SCAN:
            truncated = True
            break
        scalar, compact = _compact_scalar(value)
        if not scalar:
            continue
        if len(state) >= _TRACE_MAX_STATE:
            truncated = True
            break
        state[_short_string(name)] = compact
    return state, truncated


class _TraceBatch:
    def __init__(self, seq):
        self.seq = seq
        self.lines = {}
        self.phases = []
        self.sample_counts = {}
        self.truncated = {"lines": False, "locals": False, "history": False,
                          "state": False}

    def add_phase(self, phase):
        if phase not in self.phases:
            self.phases.append(phase)

    def trace(self, frame, event, arg):
        # sys.settrace invokes this for every Python call made by update/draw.
        # Returning None for non-live frames prevents line tracing inside the
        # firmware and renderer; only functions compiled from the user's file
        # receive the more expensive local trace.
        if frame.f_code.co_filename != LIVE_FILE:
            return None
        try:
            if event == "line":
                self._record_line(frame)
        except BaseException:
            # Instrumentation is observational. A trace bookkeeping failure
            # must never become an application failure.
            self.truncated["locals"] = True
        return self.trace

    def _record_line(self, frame):
        line = frame.f_lineno
        record = self.lines.get(line)
        if record is None:
            if len(self.lines) >= _TRACE_MAX_LINES:
                self.truncated["lines"] = True
                return
            record = {"count": 0, "locals": {}, "history": {}}
            self.lines[line] = record

        record["count"] += 1
        count = record["count"]
        snapshots = self.sample_counts.get(line, 0)
        # Capture the first few loop iterations, then powers of two. Counts are
        # still exact, while local inspection grows logarithmically rather than
        # once per pixel/cell in a drawing loop.
        should_snapshot = count <= _TRACE_MAX_HISTORY or count & (count - 1) == 0
        if not should_snapshot or snapshots >= _TRACE_MAX_LOCAL_SNAPSHOTS:
            if snapshots >= _TRACE_MAX_LOCAL_SNAPSHOTS:
                self.truncated["history"] = True
            return

        latest, scalars, was_truncated = _local_snapshot(frame)
        self.sample_counts[line] = snapshots + 1
        if was_truncated:
            self.truncated["locals"] = True
        if latest:
            record["locals"] = latest
        for name, value in scalars.items():
            history = record["history"].setdefault(name, [])
            if not history or history[-1] != value:
                history.append(value)
                if len(history) > _TRACE_MAX_HISTORY:
                    del history[0]
                    self.truncated["history"] = True

    def payload(self, app_instance):
        state, state_truncated = _app_state_snapshot(app_instance)
        self.truncated["state"] = state_truncated
        return {
            "seq": self.seq,
            "at": int(time.ticks_ms()),
            "phases": self.phases,
            "lines": self.lines,
            "state": state,
            "truncated": self.truncated,
        }


class _RuntimeTracer:
    def __init__(self, app_instance):
        self.app = app_instance
        self.batch = None
        self.last_emit = 0.0
        self.seq = 0
        self.active = False

    def _due(self):
        return _REAL_MONOTONIC() - self.last_emit >= _TRACE_INTERVAL_S

    def _begin(self):
        self.seq += 1
        self.batch = _TraceBatch(self.seq)

    def _emit(self):
        batch = self.batch
        if batch is None:
            return
        self.batch = None
        self.last_emit = _REAL_MONOTONIC()
        try:
            chost.runtimeTrace(json.dumps(batch.payload(self.app), separators=(",", ":")))
        except BaseException:
            # Losing learning telemetry is preferable to changing app behaviour.
            pass

    def call(self, phase, fn, *args, **kwargs):
        # A live method can call another live method. The outer sys.settrace hook
        # already sees that nested LIVE_FILE frame, so do not replace it.
        if self.active:
            return fn(*args, **kwargs)

        if phase == "update":
            if self.batch is not None:
                self._emit()  # a previous update was never followed by draw
            if self._due():
                self._begin()

        batch = self.batch
        if batch is None:
            return fn(*args, **kwargs)
        batch.add_phase(phase)

        previous_trace = sys.gettrace()
        try:
            sys.settrace(batch.trace)
        except BaseException:
            self.batch = None
            return fn(*args, **kwargs)

        self.active = True
        result = None
        failed = True
        try:
            result = fn(*args, **kwargs)
            failed = False
            return result
        finally:
            sys.settrace(previous_trace)
            self.active = False
            # Normally draw completes the update+draw sample. An update that
            # explicitly skips drawing, or either method raising, must flush it.
            if phase == "draw" or result is False or failed:
                self._emit()


def _install_runtime_trace(app_instance):
    """Wrap an accepted instance. Called only after its hidden probe passes."""
    runtime = _RuntimeTracer(app_instance)
    original_update = app_instance.update
    original_draw = app_instance.draw

    def traced_update(*args, **kwargs):
        return runtime.call("update", original_update, *args, **kwargs)

    def traced_draw(*args, **kwargs):
        return runtime.call("draw", original_draw, *args, **kwargs)

    # Direct dictionary writes avoid invoking an application-defined
    # __setattr__. The base App supplies __dict__, so every accepted badge app
    # supports these per-instance method closures.
    app_instance.__dict__["update"] = traced_update
    app_instance.__dict__["draw"] = traced_draw


def _probe(app_instance):
    """Run one hidden update+draw against a throwaway drawlist so runtime
    errors (not just syntax errors) reject a swap BEFORE the old app is
    stopped. The probe never touches the screen; LED writes it causes are
    rolled back (update() in some demos drives the ring directly)."""
    import ctx as _ctx
    import _sim as _simmod

    sim = _simmod._sim
    led_buf, led_now = list(sim.led_state_buf), list(sim.led_state)
    dctx = _ctx._wasm.ctx_new_drawlist(240, 240)
    try:
        app_instance.update(0)
        app_instance.draw(_ctx.Context(dctx))
    finally:
        _ctx._wasm.ctx_destroy(dctx)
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


def swap_app(src, carry=True):
    """Called (synchronously, via a PyProxy) by the worker on every edit.
    Returns True if the new code took over, False if the old app kept running."""
    old = _state["app"]
    new = None
    try:
        with open(LIVE_FILE, "w") as f:
            f.write(src)
        new = _instantiate(src)
        if old is not None and carry:
            _carry_state(old, new)
        try:
            _probe(new)
        except Exception:
            if old is None or not carry:
                raise
            # The carried state may be what broke it (e.g. an index carried
            # into a container the edit just shrank). Retry pristine before
            # rejecting a possibly-valid edit.
            eventbus.deregister(new)
            new = _instantiate(src)
            _probe(new)
    except Exception as e:
        _report("swap", e)
        if new is not None:  # drop Buttons handlers the failed instance registered
            eventbus.deregister(new)
        return False

    # The probe above deliberately calls the original methods. Instrument only
    # once the candidate is known-good, before the scheduler can run it.
    _install_runtime_trace(new)
    if old is not None:
        eventbus.emit(RequestStopAppEvent(app=old))
    eventbus.emit(RequestStartAppEvent(new, foreground=True))
    _state["app"] = new
    if "leds" not in src:
        _clear_leds()  # incoming app never drives the ring: don't inherit glow
    return True


def reset_app():
    """Fresh instance of the current code, no state carry-over."""
    try:
        with open(LIVE_FILE) as f:
            src = f.read()
    except OSError:
        return False
    return swap_app(src, carry=False)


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
    asyncio.ensure_future(_input_pump())


boot()
