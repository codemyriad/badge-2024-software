# fastcode (16) -- Part of this app is C. The badge imports fastcode.mpy, a
# native module compiled from native/fastcode.c -- no firmware rebuild, no
# reflashing. The browser preview runs the plain-Python fallback fastcode.py
# (a browser can't execute ESP32-S3 machine code); same functions, same
# answers, so what you see is what the badge computes.
#
# BUTTONS   CONFIRM rolls new numbers · CANCEL exits (on a real badge)

# Make this app's own modules importable on the badge (its folder isn't on
# sys.path there; harmless in the editor preview).
import sys
if "." in __name__:
    _d = "/" + __name__.rsplit(".", 1)[0].replace(".", "/")
    if _d not in sys.path:
        sys.path.insert(0, _d)

import random

import app
import fastcode
from events.input import Buttons, BUTTON_TYPES
from system.eventbus import eventbus
from system.scheduler.events import RequestForegroundPushEvent

# ------------------------------ tweak me -------------------------------------
BG   = (0.04, 0.05, 0.09)    # background colour
INK  = (1.0, 0.75, 0.2)      # the answer
DIM  = (0.45, 0.5, 0.62)     # captions


class FastCode(app.App):
    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False
        self.a = 20
        self.b = 22

    def update(self, delta):
        if not self.fg:
            eventbus.emit(RequestForegroundPushEvent(self))
            self.fg = True
        if self.button_states.get(BUTTON_TYPES["CONFIRM"]):
            self.button_states.clear()
            self.a = random.randint(0, 999)
            self.b = random.randint(0, 999)
        if self.button_states.get(BUTTON_TYPES["CANCEL"]):
            self.button_states.clear()
            self.minimise()
            return False
        return True

    def draw(self, ctx):
        ctx.save()
        ctx.rgb(*BG).rectangle(-120, -120, 240, 240).fill()
        ctx.text_align = ctx.CENTER

        ctx.rgb(*DIM).font_size = 16
        ctx.move_to(0, -58).text("fastcode.add(%d, %d)" % (self.a, self.b))

        ctx.rgb(*INK).font_size = 64
        ctx.move_to(0, 12).text(str(fastcode.add(self.a, self.b)))

        ctx.rgb(*DIM).font_size = 13
        ctx.move_to(0, 52).text("computed by native/fastcode.c")
        ctx.move_to(0, 70).text("press · for new numbers")
        ctx.restore()


__app_export__ = FastCode
