# hopalong (7) -- Hopalong plotter. One point hops by a fixed rule; a few thousand
# hops paint Barry Martin's strange attractor as a slowly turning cloud.
# LEARN 7/15: Feed each result back as the next input; iteration reveals an attractor.
#
# HOW IT WORKS
#   A single point plays hopscotch. Each hop it looks at where it stands
#   (x, y) and at three fixed numbers a, b, c, then jumps:
#       new x = y - sign(x) * sqrt(|b*x - c|)        new y = a - x
#   No randomness anywhere -- yet the landing spots scatter into swirls and
#   petals nobody designed. We keep the last few hundred spots on screen,
#   colour them rainbow by age, and slowly spin the whole cloud.
#
# See also:  Barry Martin's Hopalong attractor, popularised by A. K. Dewdney in
#            Scientific American (Sept 1986) -- https://en.wikibooks.org/wiki/Fractals/Hopalong
#
# BUTTONS   RIGHT/LEFT next/previous preset (fresh cloud) - CANCEL exits
import app
import math
from events.input import Buttons, BUTTON_TYPES
from system.eventbus import eventbus
from system.scheduler.events import RequestForegroundPushEvent

# ------------------------------ tweak me -------------------------------------
# Drag a number to change it (double-click, or tap on a phone, for a slider);
# the "MIN<n<MAX" notes set each slider's range.
# Each row is (a, b, c, zoom): a -4..4, b/c 0..3, zoom 1..12 px/maths unit.
# The attractor is touchy: nudge a, b or c and a different creature grows.
PRESETS = ((-2.0, 0.35, 1.2, 3.6),   # try dragging the 0.35 very slowly
           (2.1, 1.9, 0.5, 2.2),
           (-3.1, 0.2, 1.9, 2.6),
           (1.3, 1.3, 1.3, 3.0))
POINTS = 14       # 0<n<40   new hops/frame: 4 grows slowly, 30 fills quickly
KEEP = 440        # 0<n<600  remembered spots: 150 wispy, 440 dense; ~500 is budget
SPIN = 0.15       # -1<n<1   cloud spin, rad/s: -0.15 reverse, 0 fixed, 0.6 fast
ZOOM = 7.0        # 0<n<20   display px/maths unit: 3 overview, 12 close-up
DOT = 1.6         # 0<n<6    spot radius, px: 0.7 dust, 3 chunky stars
HUE_DRIFT = 0.1   # 0<n<1    hue turns/s: 0 fixed colour, 0.6 rapid cycling

# ------------------------------ try this --------------------------------------
# - nudge the first preset's b from 0.35 toward 1.0: tiny input changes regrow it
# - compare KEEP 1, 150 and 440: one landing, a wispy history, then a dense cloud
# - set SPIN to 0.0 and ZOOM to 12.0 for a still close-up of the recurrence
# - add (1.1, 0.5, 1.0, 2.5) to PRESETS, then press RIGHT to grow that rule

# ------------------------------- the hop -------------------------------------

def sign(v):
    # -1, 0 or +1: which side of zero v is on
    return 1.0 if v > 0 else (-1.0 if v < 0 else 0.0)


def hop(x, y, a, b, c):
    # Barry Martin's rule -- the next spot depends only on the current one
    return y - sign(x) * math.sqrt(abs(b * x - c)), a - x


def rainbow(h):
    # a number -> a colour around the colour wheel (only the fraction counts)
    h = h - int(h)
    i = int(h * 6)           # which sixth of the wheel we are in
    f = h * 6 - i            # how far into that sixth
    q = 1.0 - f
    if i == 0:
        return (1.0, f, 0.0)
    if i == 1:
        return (q, 1.0, 0.0)
    if i == 2:
        return (0.0, 1.0, f)
    if i == 3:
        return (0.0, q, 1.0)
    if i == 4:
        return (f, 0.0, 1.0)
    return (1.0, 0.0, q)


class Hopalong(app.App):
    """Hop the point a few times per frame; draw the trail it leaves behind."""

    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False       # have we taken the screen yet?
        self.t = 0.0          # seconds since start
        self.preset = 0       # which (a, b, c, zoom) row is live
        self.restart()

    def restart(self):
        # back to the origin with an empty trail -- new constants, new creature
        self.x = 0.0
        self.y = 0.0
        self.pts = []

    def update(self, delta):
        if not self.fg:
            eventbus.emit(RequestForegroundPushEvent(self))
            self.fg = True
        self.t += delta / 1000.0
        buttons = self.button_states
        if buttons.get(BUTTON_TYPES["CANCEL"]):
            buttons.clear()
            self.minimise()
            return False
        if buttons.get(BUTTON_TYPES["RIGHT"]):
            buttons.clear()
            self.preset = (self.preset + 1) % len(PRESETS)
            self.restart()
        if buttons.get(BUTTON_TYPES["LEFT"]):
            buttons.clear()
            self.preset = (self.preset - 1) % len(PRESETS)
            self.restart()
        a, b, c, _ = PRESETS[self.preset % len(PRESETS)]
        x, y = self.x, self.y
        for _ in range(POINTS):
            x, y = hop(x, y, a, b, c)
            self.pts.append((x, y))
        self.x, self.y = x, y
        if len(self.pts) > KEEP:
            self.pts = self.pts[-KEEP:]      # forget the oldest hops
        return True

    def draw(self, ctx):
        ctx.save()
        ctx.rgb(0, 0, 0).rectangle(-120, -120, 240, 240).fill()
        scale = PRESETS[self.preset % len(PRESETS)][3] * ZOOM
        ctx.rotate(self.t * SPIN)            # the whole cloud turns as one
        n = len(self.pts)
        base = self.t * HUE_DRIFT
        for idx in range(n):
            px, py = self.pts[idx]
            x = px * scale
            y = py * scale
            if x < -118 or x > 118 or y < -118 or y > 118:
                continue                     # off the glass -- skip it
            r, g, b = rainbow(base + idx * 0.0006)    # neighbours, kin hues
            ctx.rgba(r, g, b, 0.25 + 0.75 * (idx / n))  # newest spots glow
            ctx.rectangle(x, y, DOT, DOT).fill()
        ctx.restore()


__app_export__ = Hopalong
