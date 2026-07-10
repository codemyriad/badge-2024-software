# kaleidoscope (6) -- Hex kaleidoscope. One tiny random doodle, stamped and mirrored
# N times around the centre -- instant snowflake.
# LEARN 6/15: Build complexity by rotating and mirroring one reusable motif.
#
# HOW IT WORKS
#   A real kaleidoscope holds just ONE pinch of coloured junk -- the mirrors
#   do everything else. Same trick here: each frame we draw one small doodle
#   (a spoke plus two drifting dots), rotate-stamp it N times around the
#   centre, and stamp a flipped twin each time so the wedges mirror like
#   glass. The doodle is random; the symmetry is what makes it beautiful.
#
# BUTTONS   CONFIRM new random doodle - RIGHT/LEFT change symmetry - CANCEL exits
import app
import math
import random
from events.input import Buttons, BUTTON_TYPES
from system.eventbus import eventbus
from system.scheduler.events import RequestForegroundPushEvent

# ------------------------------ tweak me -------------------------------------
# Drag a number to change it (double-click, or tap on a phone, for a slider);
# the "MIN<n<MAX" notes set each slider's range.
SYMMETRIES = (6, 8, 12)   # wedge counts (3..24): 3 sparse, 12 lacy; buttons choose
WHIRL      = 0.2          # -1<n<2   whole-flake spin, rad/s: -0.4 reverse, 1 fast
HUE_DRIFT  = 0.05         # 0<n<1    hue turns/s: 0 fixed, 0.40 rushing rainbow
SQUASH     = 0.5          # 0<n<2    orbit y/x ratio: 0.1 flat, 1.0 circle, 2 tall
LINE_W     = 2.0          # 0<n<12   spoke width, px: 1 hairline, 6 chunky
ORBIT_MIN  = 30           # 0<n<120  minimum orbit radius, px: 10 central, 60 wide
ORBIT_MAX  = 80           # 0<n<120  maximum orbit radius, px: 40 tight, 118 rim
SPIN_MIN   = 0.6          # 0<n<6    minimum motif spin, rad/s: 0.1 lazy, 2 lively
SPIN_MAX   = 2.2          # 0<n<6    maximum motif spin, rad/s: 1 calm, 5 dizzy
DOT_MIN    = 6            # 0<n<40   minimum dot radius, px: 2 speck, 12 bead
DOT_MAX    = 16           # 0<n<40   maximum dot radius, px: 10 neat, 30 bold
REACH_MIN  = 60           # 0<n<120  minimum spoke length, px: 20 core, 60 half-way
REACH_MAX  = 105          # 0<n<120  maximum spoke length, px: 80 short, 118 rim

# ------------------------------ try this --------------------------------------
# - compare SYMMETRIES (3,) and (12,): the same motif becomes sparse or lacy
# - set WHIRL to -0.4 and SQUASH to 1.0: reverse spin with circular orbits
# - in motif(), change `line_to(self.reach, 0)` to `line_to(self.reach, 40)`:
#   one bent spoke is transformed into every zigzag in the star

TAU = 6.28318

# ---------------------------- a pocket rainbow --------------------------------

def rainbow(h):
    # hue 0..1 -> (r,g,b), walking the six edges of the colour wheel
    h = h - int(h)
    i = int(h * 6)
    f = h * 6 - i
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


class Kaleidoscope(app.App):
    """Roll a random doodle, then let rotational symmetry do the beauty."""

    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False      # have we taken the screen yet?
        self.t = 0.0         # seconds since start
        self.symi = 0        # which entry of SYMMETRIES is live
        self.reseed()

    def reseed(self):
        # roll a fresh doodle: how far the big dot orbits, how fast, how big
        self.orbit = random.uniform(ORBIT_MIN, ORBIT_MAX)
        self.spin = random.uniform(SPIN_MIN, SPIN_MAX) * random.choice((-1, 1))
        self.dot = random.uniform(DOT_MIN, DOT_MAX)
        self.hue = random.random()
        self.reach = random.uniform(REACH_MIN, REACH_MAX)

    def update(self, delta):
        if not self.fg:
            eventbus.emit(RequestForegroundPushEvent(self))
            self.fg = True
        self.t += delta / 1000.0
        b = self.button_states
        if b.get(BUTTON_TYPES["CANCEL"]):
            b.clear()
            self.minimise()
            return False
        if b.get(BUTTON_TYPES["CONFIRM"]):
            b.clear()
            self.reseed()
        if b.get(BUTTON_TYPES["RIGHT"]):
            b.clear()
            self.symi = (self.symi + 1) % len(SYMMETRIES)
        if b.get(BUTTON_TYPES["LEFT"]):
            b.clear()
            self.symi = (self.symi - 1) % len(SYMMETRIES)
        return True

    def motif(self, ctx):
        # the ONE doodle everything is made of: a spoke and two riding dots
        angle = self.t * self.spin
        ox = math.cos(angle) * self.orbit           # the big dot rides an oval
        oy = math.sin(angle) * self.orbit * SQUASH
        r, g, b = rainbow(self.hue + self.t * HUE_DRIFT)
        ctx.line_width = LINE_W
        ctx.rgba(r, g, b, 0.9)
        ctx.move_to(0, 0).line_to(self.reach, 0).stroke()
        ctx.rgba(b, r, g, 0.85)   # same rainbow, channels shuffled: free harmony
        ctx.arc(ox, oy, self.dot, 0, TAU, True).fill()
        ctx.rgba(g, b, r, 0.6)
        ctx.arc(self.reach * 0.7,   # little dot sits 70% of the way out...
                6,                  # ...and 6 px off the spoke, so mirrors show
                self.dot * 0.5, 0, TAU, True).fill()

    def draw(self, ctx):
        ctx.save()
        ctx.rgb(0, 0, 0).rectangle(-120, -120, 240, 240).fill()
        sym = SYMMETRIES[self.symi % len(SYMMETRIES)]
        ctx.rotate(self.t * WHIRL)         # the whole flake turns, slowly
        for s in range(sym):
            ctx.save()
            ctx.rotate(TAU * s / sym)      # swing round to this wedge...
            self.motif(ctx)                # ...stamp the doodle...
            ctx.scale(1.0, -1.0)           # ...flip it like a mirror...
            self.motif(ctx)                # ...and stamp its twin
            ctx.restore()
        ctx.restore()


__app_export__ = Kaleidoscope
