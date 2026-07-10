# moire (2) -- Moire rings. Two families of thin rings drift past each other with
# a slight phase mismatch; the interference does the work, not the code.
# LEARN 2/15: Combine two repeated patterns; their small differences make structure.
#
# HOW IT WORKS
#   Draw one family of thin rings. Draw a second, identical family, mirrored
#   through the middle of the screen. Each family is boring on its own -- but
#   where the two overlap, their lines almost-but-not-quite line up, and your
#   eye invents big swirling curves nobody actually drew. That ghost pattern
#   is a moire: you've seen it where two fences overlap, or when a striped
#   shirt shimmers on TV.
#
# BUTTONS   RIGHT or LEFT swap circles <-> hexagons - CANCEL exits
import app
import math
from events.input import Buttons, BUTTON_TYPES
from system.eventbus import eventbus
from system.scheduler.events import RequestForegroundPushEvent

# ------------------------------ tweak me -------------------------------------
# Drag a number to change it (double-click, or tap on a phone, for a slider);
# the "MIN<n<MAX" notes set each slider's range.
RINGS    = 11                  # 4<n<24   rings/family: 6 airy, 16 dense interference
RING_GAP = 8.0                 # 2<n<16   radius step, px: 5 tight bands, 12 wide bands
INNER    = 14                  # 0<n<40   first radius, px: 0 closed centre, 30 big hole
DRIFT    = 30.0                # 0<n<100  centre travel, px: 0 fixed, 70 wide orbit
SPEED    = 1.0                 # 0<n<5    drift multiplier: 0 frozen, 3 fast
STAGGER  = 0.30                # 0<n<1    phase lag, rad/ring: 0 rigid, 0.9 tangled
SIDES    = 6                   # 3<n<12   polygon corners: 3 triangles, 6 hexagons
LINE_W   = 1.6                 # 0<n<6    stroke width, px: 0.7 fine, 3 bold
CYAN     = (0.15, 0.75, 1.0)   # family-one RGB (each 0..1); tap the swatch
PINK     = (1.0, 0.25, 0.55)   # mirrored-family RGB (each 0..1)

# ------------------------------ try this --------------------------------------
# - set STAGGER to 0.0: each family becomes one rigid target, not a folded cloud
# - change the wander line's 1.3 to 1.0: oval paths become exact circles
# - press RIGHT for polygons, then compare SIDES 3, 4 and 12: triangle, diamond,
#   then a shape that reads almost as a circle

# ------------------------------ ring shapes ----------------------------------

def circle_ring(ctx, cx, cy, radius):
    # one thin circle outline
    ctx.arc(cx, cy, radius, 0, 6.2832, True).stroke()


def polygon_ring(ctx, cx, cy, radius, spin):
    # walk SIDES corners around the centre and join the dots
    step = 6.2832 / SIDES
    ctx.begin_path()
    for corner in range(SIDES + 1):
        angle = spin + corner * step
        x = cx + radius * math.cos(angle)
        y = cy + radius * math.sin(angle)
        if corner == 0:
            ctx.move_to(x, y)
        else:
            ctx.line_to(x, y)
    ctx.stroke()


class Moire(app.App):
    """Keep time, flip shapes on RIGHT, draw the two mirrored ring families."""

    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False        # have we taken the screen yet?
        self.t = 0.0           # the one clock everything drifts by
        self.hexed = False     # False = circles, True = polygons

    def update(self, delta):
        if not self.fg:
            eventbus.emit(RequestForegroundPushEvent(self))
            self.fg = True
        self.t += (delta / 1500.0) * SPEED
        b = self.button_states
        if b.get(BUTTON_TYPES["CANCEL"]):
            b.clear()
            self.minimise()
            return False
        if b.get(BUTTON_TYPES["RIGHT"]) or b.get(BUTTON_TYPES["LEFT"]):
            b.clear()
            self.hexed = not self.hexed
        return True

    def ring(self, ctx, cx, cy, radius, spin):
        # one ring, drawn as whichever shape RIGHT has picked
        if self.hexed:
            polygon_ring(ctx, cx, cy, radius, spin)
        else:
            circle_ring(ctx, cx, cy, radius)

    def draw(self, ctx):
        ctx.save()
        ctx.rgb(0, 0, 0).rectangle(-120, -120, 240, 240).fill()
        ctx.line_width = LINE_W           # thin lines moire best
        t = self.t
        spin = t * 0.4                    # how fast the hexagons rotate
        for k in range(RINGS):
            # each ring's centre wanders its own loopy path; STAGGER makes
            # ring k lag ring k-1 a little, so the family stretches and folds
            wobble = t + k * STAGGER
            ox = math.sin(wobble) * DRIFT
            oy = math.cos(wobble * 1.3) * DRIFT   # 0<n<3  axis ratio: 1 round, 1.3 loopy
            radius = INNER + k * RING_GAP         # the innermost ring
            # family one: cool, outer rings a shade warmer to hint at depth
            ctx.rgba(CYAN[0] + 0.05 * k, CYAN[1], CYAN[2], 0.42)
            self.ring(ctx, ox, oy, radius, spin)
            # family two: warm, at the exact mirror spot, spinning backwards
            ctx.rgba(PINK[0], PINK[1] + 0.04 * k, PINK[2], 0.40)
            self.ring(ctx, -ox, -oy, radius, -spin)
        ctx.restore()


__app_export__ = Moire
