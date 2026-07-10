# hopalong (7) -- Hopalong attractor. One point follows a simple rule; hundreds
# of hops reveal a slowly turning cloud of swirls and petals.
#
# HOW IT WORKS
#   A single point plays hopscotch. For each jump, it takes its current position
#   (x, y) and three fixed numbers a, b, and c, then applies this rule:
#       new x = y - sign(x) * sqrt(|b*x - c|)        new y = a - x
#   There is no randomness in the motion, yet its landing spots gather into
#   swirls and petals nobody designed. We keep the newest few hundred on
#   screen, colour them like a rainbow by age, and slowly turn the whole cloud.
#
# See also:  Barry Martin's Hopalong attractor, popularised by A. K. Dewdney in
#            Scientific American (Sept 1986) -- https://en.wikibooks.org/wiki/Fractals/Hopalong
#
# BUTTONS   LEFT/RIGHT previous/next preset (fresh cloud) - CANCEL exits
import app
import math
from events.input import Buttons, BUTTON_TYPES
from system.eventbus import eventbus
from system.scheduler.events import RequestForegroundPushEvent

# ------------------------------ tweak me -------------------------------------
# Drag a number to change it. Double-click it (or tap it on a phone) for a slider.
# A "MIN<n<MAX" note sets the slider's range.
# Each preset is (a, b, c, zoom). The attractor is sensitive: nudge a, b,
# or c a little and a completely different creature grows in its place.
PRESETS = ((-2.0, 0.35, 1.2, 3.6),   # drag the 0.35 very slowly
           (2.1, 1.9, 0.5, 2.2),
           (-3.1, 0.2, 1.9, 2.6),
           (1.3, 1.3, 1.3, 3.0))
POINTS = 14       # new hops per frame; try 30 to fill in faster 0<n<40
# Each retained spot is one draw call; about 500 per frame is the badge's budget.
KEEP = 440        # spots kept on screen; try 150 for wispy trails 0<n<600
SPIN = 0.15       # cloud rotation speed; -0.15 reverses, 0.6 whirls -1<n<1
ZOOM = 7.0        # base pixels per maths unit; presets scale this too 0<n<20
DOT = 1.6         # size of each spot; try 3.0 for chunky stars 0<n<6
HUE_DRIFT = 0.1   # colour cycling speed; 0.6 makes a disco 0<n<1
HUE_STEP = 0.0006 # hue change between consecutive hops; 0 is one colour -0.01<n<0.01
OLD_ALPHA = 0.25  # opacity of the oldest spots; 0 is misty, 1 keeps every spot 0<n<1

# ------------------------------- the hop -------------------------------------

def sign(v):
    # Return -1, 0, or +1 to say which side of zero v lies on.
    return 1.0 if v > 0 else (-1.0 if v < 0 else 0.0)


def hop(x, y, a, b, c):
    # Barry Martin's rule: the next spot depends only on the current one.
    return y - sign(x) * math.sqrt(abs(b * x - c)), a - x


def rainbow(h):
    # Turn a number into a colour around the wheel; only its fraction matters.
    h = h % 1.0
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
    """Hop the point several times per frame and draw its newest landings."""

    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False       # have we taken the screen yet?
        self.t = 0.0          # seconds since start
        self.preset = 0       # which (a, b, c, zoom) row is live
        self.restart()

    def restart(self):
        # Return to the origin with an empty trail: new constants, new creature.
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
        keep = max(0, KEEP)
        if keep == 0:
            self.pts = []
        elif len(self.pts) > keep:
            self.pts = self.pts[-keep:]      # Forget the oldest landings.
        return True

    def draw(self, ctx):
        ctx.save()
        ctx.rgb(0, 0, 0).rectangle(-120, -120, 240, 240).fill()
        scale = PRESETS[self.preset % len(PRESETS)][3] * ZOOM
        ctx.rotate(self.t * SPIN)            # The whole cloud turns as one.
        n = len(self.pts)
        base = self.t * HUE_DRIFT
        for idx in range(n):
            px, py = self.pts[idx]
            x = px * scale
            y = py * scale
            if x < -118 or x > 118 or y < -118 or y > 118:
                continue                     # Skip points beyond the glass.
            r, g, b = rainbow(base + idx * HUE_STEP)
            alpha = OLD_ALPHA + (1.0 - OLD_ALPHA) * (idx / n)
            ctx.rgba(r, g, b, alpha)          # Newest spots glow brightest.
            ctx.rectangle(x, y, DOT, DOT).fill()
        ctx.restore()


__app_export__ = Hopalong

# ------------------------------ try this --------------------------------------
# - Ease the first preset's 0.35 towards 1.0 in tiny steps. At every stop, the
#   creature melts and grows into a new shape.
# - Set HUE_STEP to 0.006 and OLD_ALPHA to 0.05. Rainbow bands ripple through a
#   trail whose oldest landings dissolve almost completely into mist.
# - Add (1.1, 0.5, 1.0, 2.5) to the end of PRESETS, then choose it with RIGHT.
#   This gentle creature stays almost entirely on the glass.
