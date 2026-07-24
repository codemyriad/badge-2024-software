# kaleidoscope (6) -- Pocket kaleidoscope. Rotate and mirror one tiny moving
# motif around the centre, and an instant snowflake appears.
#
# HOW IT WORKS
#   A real kaleidoscope needs only a pinch of coloured pieces; its mirrors do
#   everything else. We use the same trick. Each frame, we draw one small motif
#   (a spoke and two drifting dots), stamp it around the centre, then stamp a
#   flipped twin in every wedge. The motif is simple; symmetry makes it bloom.
#   CONFIRM throws fresh dice for the motif's orbit, spin, size and reach; the
#   MIN/MAX knobs below fence those dice in, so a drag reshapes the flake
#   without rerolling it. The twelve bezel LEDs answer the glass with the same
#   rainbow, turning in step with the flake.
#
# See also:  kaleidoscopes -- https://en.wikipedia.org/wiki/Kaleidoscope
#            play with the maths of mirrors (its name is dihedral symmetry) --
#            https://mathigon.org/course/transformations
#
# BUTTONS   LEFT/RIGHT previous/next symmetry - CONFIRM rerolls the dice -
#           CANCEL exits
import app
import math
import random
from events.input import Buttons, BUTTON_TYPES
from system.eventbus import eventbus
from system.scheduler.events import RequestForegroundPushEvent
from system.patterndisplay.events import PatternDisable, PatternEnable
from tildagonos import tildagonos

# ------------------------------ tweak me -------------------------------------
# Drag a number to change it. Double-click it (or tap it on a phone) for a slider.
# A "MIN<n<MAX" note sets the slider's range; a/b/c select values in a tuple.
SYMMETRIES = (6, 8, 12)   # rotations; LEFT/RIGHT pick one, the label names it 2<a<24 2<b<24 2<c<24
WHIRL      = 0.2          # whole-flake spin; try 1.0 or -0.4 -1<n<2
HUE_DRIFT  = 0.05         # rainbow drift; rush it with 0.40 0<n<1
SQUASH     = 0.5          # dot orbit: 1.0 round, 0.1 a flat pancake 0<n<2
LINE_W     = 2.0          # spoke thickness; try a chunky 6.0 0<n<12
BUD_REACH  = 0.7          # little dot's position along the spoke; try 0.3 0<n<1
BUD_OFFSET = 6            # little dot's sideways step; 30 makes sharp petals -40<n<40
BUD_SCALE  = 0.5          # little dot size compared with the big one 0<n<2
# The four MIN/MAX pairs below fence the dice: each CONFIRM rolls a fresh
# spot inside every fence, and dragging a fence reshapes the current roll.
ORBIT_MIN  = 30           # closest big-dot orbit; try 10 0<n<120
ORBIT_MAX  = 80           # furthest big-dot orbit; 118 gets wild 0<n<120
SPIN_MIN   = 0.6          # slowest reroll spin; try a lazy 0.1 0<n<6
SPIN_MAX   = 2.2          # fastest reroll spin; try a dizzy 5.0 0<n<6
DOT_MIN    = 6            # smallest possible dot radius; try 12 0<n<40
DOT_MAX    = 16           # biggest possible dot radius; try 30, then CONFIRM 0<n<40
REACH_MIN  = 60           # shortest possible spoke; try 20 0<n<120
REACH_MAX  = 105          # longest possible spoke; 118 kisses the rim 0<n<120

# --------------------------- pick the colours ---------------------------------
# TINT filters everything: white keeps the rainbow honest, anything else washes
# glass and LEDs together -- tap its swatch for a picker. Then choose whether
# the motif wears three shuffles of the moving rainbow or is dipped whole into
# one colour of it. Clicking a name repaints the flake you already have; its
# shape is carried across edits.
TINT = (1.0, 1.0, 1.0)    # try a rose wash (1.0, 0.6, 0.8)
COLOURS = "rainbow"     #: rainbow
# COLOURS = "single"    #: single

TAU = 6.28318   # one full turn in radians -- the maths needs it exact, so let it be

# ---------------------------- a pocket rainbow --------------------------------
# rainbow() walks the six edges of the colour wheel -- the same journey as the
# "hue" slider in a colour picker: https://en.wikipedia.org/wiki/HSL_and_HSV

def rainbow(h):
    # Walk hue 0..1 along the six edges of the colour wheel to make (r,g,b).
    h = h % 1.0   # Modulo also wraps negative hues safely back into 0..1.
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


def tinted(colour):
    # Filter a colour through the TINT swatch, channel by channel.
    return (colour[0] * TINT[0], colour[1] * TINT[1], colour[2] * TINT[2])


class Kaleidoscope(app.App):
    """Reroll a small motif, then let rotational symmetry make it bloom."""

    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False      # have we taken the screen and LEDs yet?
        self.t = 0.0         # seconds since start
        self.symi = 0        # which entry of SYMMETRIES is live
        # Angles accumulate a little every frame, so dragging a speed knob
        # (WHIRL, HUE_DRIFT, SPIN_*) steers the motion smoothly instead of
        # teleporting the flake to wherever the new speed "would have" put it.
        self.whirl_a = 0.0   # whole-flake rotation so far, in radians
        self.spin_a = 0.0    # big-dot orbit angle so far
        self.hue_a = 0.0     # rainbow distance travelled so far
        self.reseed()

    # Carry time, the symmetry choice, the accumulated angles and the dice
    # rolls, so edits reshape the living flake. TINT and COLOURS stay out: an
    # edit re-reads them from the constants above, so a click on a name or a
    # tap on the swatch repaints instantly.
    __live_state__ = ("fg", "t", "symi", "roll_orbit", "roll_spin",
                      "roll_dot", "roll_reach", "spin_dir", "hue",
                      "whirl_a", "spin_a", "hue_a", "born")

    def reseed(self):
        # Throw the dice, but keep every roll as a plain 0..1 amount. The
        # real orbit, spin, size and reach are mixed from these each frame,
        # so dragging a MIN or MAX knob reshapes the flake you are watching --
        # only CONFIRM rolls new dice.
        self.roll_orbit = random.random()
        self.roll_spin = random.random()
        self.roll_dot = random.random()
        self.roll_reach = random.random()
        self.spin_dir = random.choice((-1, 1))
        self.hue = random.random()
        self.born = self.t   # When these dice were thrown -- the bloom clock.

    def update(self, delta):
        if not self.fg:
            eventbus.emit(RequestForegroundPushEvent(self))
            eventbus.emit(PatternDisable())   # Borrow the LED ring.
            self.fg = True
        dt = delta / 1000.0
        self.t += dt
        self.whirl_a += dt * WHIRL
        self.hue_a += dt * HUE_DRIFT
        self.spin_a += dt * (SPIN_MIN + self.roll_spin *
                             (SPIN_MAX - SPIN_MIN)) * self.spin_dir
        b = self.button_states
        if b.get(BUTTON_TYPES["CANCEL"]):
            b.clear()
            eventbus.emit(PatternEnable())    # Hand the ring back.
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
        self.light_ring()
        return True

    def mix(self):
        # The mirrors stamp one identical motif 2*sym times a frame, so mix
        # the dice, the trig and the colours once here -- not once per stamp.
        orbit = ORBIT_MIN + self.roll_orbit * (ORBIT_MAX - ORBIT_MIN)
        dot = DOT_MIN + self.roll_dot * (DOT_MAX - DOT_MIN)
        reach = REACH_MIN + self.roll_reach * (REACH_MAX - REACH_MIN)
        ox = math.cos(self.spin_a) * orbit         # The big dot rides an oval.
        oy = math.sin(self.spin_a) * orbit * SQUASH
        raw = rainbow(self.hue + self.hue_a)
        if COLOURS == "single":
            big = bud = raw                        # The whole motif, dipped once.
        else:
            # Shuffle the raw rainbow BEFORE tinting, so a rose TINT stays
            # rose on every element instead of wandering to another channel.
            big, bud = (raw[2], raw[0], raw[1]), (raw[1], raw[2], raw[0])
        return (ox, oy, dot, reach, tinted(raw), tinted(big), tinted(bud))

    def motif(self, ctx, m):
        # This one motif -- a spoke and two riding dots -- makes the whole image.
        ox, oy, dot, reach, spoke, big, bud = m
        ctx.rgba(spoke[0], spoke[1], spoke[2], 0.9)
        ctx.move_to(0, 0).line_to(reach, 0).stroke()
        ctx.rgba(big[0], big[1], big[2], 0.85)
        ctx.arc(ox, oy, dot, 0, TAU, True).fill()
        ctx.rgba(bud[0], bud[1], bud[2], 0.6)
        # The little dot rides partway along and just off to the side of the spoke.
        ctx.arc(reach * BUD_REACH,
                BUD_OFFSET,
                dot * BUD_SCALE, 0, TAU, True).fill()

    def light_ring(self):
        # The bezel answers the glass: the same rainbow at twelve stops,
        # washed by the same TINT, turning in step with the flake's WHIRL.
        base = self.hue + self.hue_a - self.whirl_a / TAU
        for i in range(1, 13):
            r, g, b = tinted(rainbow(base + i / 12.0))
            tildagonos.leds[i] = (int(r * 255), int(g * 255), int(b * 255))
        tildagonos.leds.write()

    def draw(self, ctx):
        ctx.save()
        ctx.rgb(0, 0, 0).rectangle(-120, -120, 240, 240).fill()
        sym = SYMMETRIES[self.symi % len(SYMMETRIES)]
        m = self.mix()                     # Everything the stamps share, made once.
        ctx.line_width = LINE_W
        ctx.save()
        ctx.rotate(self.whirl_a)           # The whole flake turns slowly.
        pop = min(1.0, (self.t - self.born) / 0.4)
        ctx.scale(pop * (2 - pop), pop * (2 - pop))   # A fresh roll blooms in.
        for s in range(sym):
            ctx.save()
            ctx.rotate(TAU * s / sym)      # swing round to this wedge...
            self.motif(ctx, m)             # ...stamp the doodle...
            ctx.scale(1.0, -1.0)           # ...flip it like a mirror...
            self.motif(ctx, m)             # ...and stamp its twin
            ctx.restore()
        ctx.restore()
        ctx.rgb(0.7, 0.7, 0.7)             # Name the symmetry, like tixy does.
        ctx.font_size = 16
        ctx.text_align = ctx.CENTER
        ctx.move_to(0, 112).text(str(sym) + "-fold")
        ctx.restore()


__app_export__ = Kaleidoscope

# ------------------------------ try this --------------------------------------
# - Drag ORBIT_MAX slowly and watch the same flake stretch -- a drag never
#   rerolls the design; only CONFIRM throws the dice. Barely moving? This roll
#   landed near ORBIT_MIN, so drag that knob instead, or CONFIRM a new roll.
# - Tap the TINT swatch and pull the picker around: glass and bezel LEDs wash
#   together, because both drink from the same rainbow() above.
# - Raise the 12 in SYMMETRIES to 24, then press RIGHT until the label says
#   24-fold: the snowflake becomes a lace doily.
# - For a finale, drop SQUASH to 0.05: every orbit flattens onto its spoke and
#   the flower keeps collapsing through the centre and bursting back out.
#   Raise SPIN_MAX to 5.0 and CONFIRM until you catch a fast one.
