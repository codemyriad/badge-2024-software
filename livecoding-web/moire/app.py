# moire (2) -- Moiré rings. Two families of fine rings drift through one
# another; the interference pattern does the drawing.
#
# HOW IT WORKS
#   First draw one family of thin rings, then reflect every centre to make a
#   second family. LOOP_Y shapes their drifting path. In polygon mode, SPIN turns
#   the twins in opposite directions. Each family is simple alone; together,
#   their lines repeatedly align and slip apart. Your eye gathers those
#   near-matches into broad curves that nobody drew. The same ghostly moiré
#   pattern appears in overlapping fences and striped shirts that shimmer on
#   camera.
#
# See also:  moiré patterns -- https://en.wikipedia.org/wiki/Moir%C3%A9_pattern
#
# BUTTONS   LEFT/RIGHT swap circles/polygons - CANCEL exits
import app
import math
from events.input import Buttons, BUTTON_TYPES
from system.eventbus import eventbus
from system.scheduler.events import RequestForegroundPushEvent

# ------------------------------ tweak me -------------------------------------
# Drag a number to change it. Double-click it (or tap it on a phone) for a slider.
# A "MIN<n<MAX" note sets the slider's range.
RINGS    = 11                  # rings per family; try 6 for space or 16 for density 4<n<24
RING_GAP = 8.0                 # gap between radii in px; try 5.0 for tight lines 2<n<16
INNER    = 14                  # innermost radius; try 30 for a wide empty centre 0<n<40
DRIFT    = 30.0                # off-centre drift in px; try 70.0 for wide sweeps 0<n<100
SPEED    = 1.0                 # drift speed; try 3.0 for a dizzy spell 0<n<5
STAGGER  = 0.30                # delay between rings; try 0.0 for rigid or 0.9 for fluid 0<n<1
LOOP_Y   = 1.3                 # vertical drift rhythm; 1.0 traces a simple circle 0<n<3
SIDES    = 6                   # corners in polygon mode; try 3 for triangles 3<n<12
SPIN     = 0.4                 # polygon turn rate; negative reverses direction -2<n<2
LINE_W   = 1.6                 # line width in px; try 0.8 for fine or 3.0 for bold 0<n<6
CYAN     = (0.15, 0.75, 1.0)   # first family's colour -- tap the swatch
PINK     = (1.0, 0.25, 0.55)   # second family's colour (the mirror twin)

# ------------------------------ ring shapes ----------------------------------

def circle_ring(ctx, cx, cy, radius):
    # One fine circle outline.
    ctx.arc(cx, cy, radius, 0, 6.2832, True).stroke()


def polygon_ring(ctx, cx, cy, radius, spin):
    # Walk SIDES corners around the centre and join the dots.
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
    """Drift two mirrored ring families and switch their shared shape."""

    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False        # Have we taken the screen yet?
        self.t = 0.0           # The shared clock behind every drift.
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
        # Draw one ring in whichever shape the buttons have selected.
        if self.hexed:
            polygon_ring(ctx, cx, cy, radius, spin)
        else:
            circle_ring(ctx, cx, cy, radius)

    def draw(self, ctx):
        ctx.save()
        ctx.rgb(0, 0, 0).rectangle(-120, -120, 240, 240).fill()
        ctx.line_width = LINE_W           # Fine lines reveal the moire pattern best.
        t = self.t
        spin = t * SPIN                   # How fast the polygons rotate.
        for k in range(RINGS):
            # Each ring's centre follows a looping path. STAGGER makes ring k
            # trail ring k-1, stretching and folding the family as it moves.
            wobble = t + k * STAGGER
            ox = math.sin(wobble) * DRIFT
            oy = math.cos(wobble * LOOP_Y) * DRIFT
            radius = INNER + k * RING_GAP         # This ring's radius.
            # Family one is cool, with warmer outer rings hinting at depth.
            ctx.rgba(min(1.0, CYAN[0] + 0.05 * k), CYAN[1], CYAN[2], 0.42)
            self.ring(ctx, ox, oy, radius, spin)
            # Family two is warm, perfectly mirrored, and spins backwards.
            ctx.rgba(PINK[0], min(1.0, PINK[1] + 0.04 * k), PINK[2], 0.40)
            self.ring(ctx, -ox, -oy, radius, -spin)
        ctx.restore()


__app_export__ = Moire

# ------------------------------ try this --------------------------------------
# - Set STAGGER to 0.0. Each family snaps into a rigid bullseye, leaving two
#   targets to orbit instead of one billowing interference cloud.
# - Set LOOP_Y to 1.0. Every centre now travels in a perfect circle, so the
#   pattern stops folding and simply orbits.
# - Press RIGHT for polygons, then lower SIDES to 3 for a drifting triangular
#   moiré. Four sides make diamonds; twelve are almost circles again.
