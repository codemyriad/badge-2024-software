# kaleidoscope (6) -- Pocket kaleidoscope. Rotate and mirror one tiny moving
# motif around the centre, and an instant snowflake appears.
#
# HOW IT WORKS
#   A real kaleidoscope needs only a pinch of coloured pieces; its mirrors do
#   everything else. We use the same trick. Each frame, we draw one small motif
#   (a spoke and two drifting dots), stamp it around the centre, then stamp a
#   flipped twin in every wedge. The motif is simple; symmetry makes it bloom.
#
# See also:  kaleidoscopes -- https://en.wikipedia.org/wiki/Kaleidoscope
#
# BUTTONS   LEFT/RIGHT previous/next symmetry - CONFIRM rerolls - CANCEL exits
import app
import math
import random
from events.input import Buttons, BUTTON_TYPES
from system.eventbus import eventbus
from system.scheduler.events import RequestForegroundPushEvent

# ------------------------------ tweak me -------------------------------------
# Drag a number to change it. Double-click it (or tap it on a phone) for a slider.
# A "MIN<n<MAX" note sets the slider's range.
SYMMETRIES = (6, 8, 12)   # rotations LEFT/RIGHT step through; try (3, 5, 7)
WHIRL      = 0.2          # whole-flake spin; try 1.0 or -0.4 -1<n<2
HUE_DRIFT  = 0.05         # rainbow drift; rush it with 0.40 0<n<1
SQUASH     = 0.5          # dot orbit: 1.0 round, 0.1 a flat pancake 0<n<2
LINE_W     = 2.0          # spoke thickness; try a chunky 6.0 0<n<12
BUD_REACH  = 0.7          # little dot's position along the spoke; try 0.3 0<n<1
BUD_OFFSET = 6            # little dot's sideways step; 30 makes sharp petals -40<n<40
BUD_SCALE  = 0.5          # little dot size compared with the big one 0<n<2
ORBIT_MIN  = 30           # closest big-dot orbit; try 10 0<n<120
ORBIT_MAX  = 80           # furthest big-dot orbit; 118 gets wild 0<n<120
SPIN_MIN   = 0.6          # slowest reroll spin; try a lazy 0.1 0<n<6
SPIN_MAX   = 2.2          # fastest reroll spin; try a dizzy 5.0 0<n<6
DOT_MIN    = 6            # smallest possible dot radius; try 12 0<n<40
DOT_MAX    = 16           # biggest possible dot radius; try 30, then CONFIRM 0<n<40
REACH_MIN  = 60           # shortest possible spoke; try 20 0<n<120
REACH_MAX  = 105          # longest possible spoke; 118 kisses the rim 0<n<120

TAU = 6.28318

# ---------------------------- a pocket rainbow --------------------------------

def rainbow(h):
    # Walk hue 0..1 along the six edges of the colour wheel to make (r,g,b).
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
    """Reroll a small motif, then let rotational symmetry make it bloom."""

    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False      # have we taken the screen yet?
        self.t = 0.0         # seconds since start
        self.symi = 0        # which entry of SYMMETRIES is live
        self.reseed()

    # Keep time and symmetry; reroll the motif so edited ranges take effect.
    __live_state__ = ("fg", "t", "symi")

    def reseed(self):
        # Reroll the motif's orbit, speed, dot size, hue, and spoke reach.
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
        # This one motif -- a spoke and two riding dots -- makes the whole image.
        angle = self.t * self.spin
        ox = math.cos(angle) * self.orbit           # The big dot rides an oval.
        oy = math.sin(angle) * self.orbit * SQUASH
        r, g, b = rainbow(self.hue + self.t * HUE_DRIFT)
        ctx.line_width = LINE_W
        ctx.rgba(r, g, b, 0.9)
        ctx.move_to(0, 0).line_to(self.reach, 0).stroke()
        ctx.rgba(b, r, g, 0.85)   # Shuffle one rainbow into a matching colour.
        ctx.arc(ox, oy, self.dot, 0, TAU, True).fill()
        ctx.rgba(g, b, r, 0.6)
        # The little dot rides partway along and just off to the side of the spoke.
        ctx.arc(self.reach * BUD_REACH,
                BUD_OFFSET,
                self.dot * BUD_SCALE, 0, TAU, True).fill()

    def draw(self, ctx):
        ctx.save()
        ctx.rgb(0, 0, 0).rectangle(-120, -120, 240, 240).fill()
        sym = SYMMETRIES[self.symi % len(SYMMETRIES)]
        ctx.rotate(self.t * WHIRL)         # The whole flake turns slowly.
        for s in range(sym):
            ctx.save()
            ctx.rotate(TAU * s / sym)      # swing round to this wedge...
            self.motif(ctx)                # ...stamp the doodle...
            ctx.scale(1.0, -1.0)           # ...flip it like a mirror...
            self.motif(ctx)                # ...and stamp its twin
            ctx.restore()
        ctx.restore()


__app_export__ = Kaleidoscope

# ------------------------------ try this --------------------------------------
# - Raise the 12 in SYMMETRIES to 24, then choose it with RIGHT: the snowflake
#   becomes a lace doily.
# - Set WHIRL to -0.4 and SQUASH to 1.0 for reverse spin and perfectly round
#   orbits.
# - Set BUD_OFFSET to 30 and BUD_REACH to 0.3. The mirrors pull the little dots
#   into a ring of sharp, floating petals near the centre.
