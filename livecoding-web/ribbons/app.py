# ribbons (13) -- Drifting ribbons. Wavy anchor points are threaded into smooth
# curves, then phase-shifted copies weave themselves into a living braid.
#
# HOW IT WORKS
#   Each ribbon begins as a row of invisible anchor points spread from left
#   to right. Every frame, each anchor rides two sine waves: one broad, slow
#   swing shaped by TWIST and one gentler wobble. The result drifts like seaweed
#   in a current. quad_to then aims the curve at each anchor and carries it
#   through the next midpoint -- a classic shortcut for drawing a smooth,
#   kink-free spline. Give each copy a different phase and the ribbons braid.
#
# See also:  the old "Mystify" screensaver -- https://en.wikipedia.org/wiki/Mystify
#
# BUTTONS   LEFT/RIGHT previous/next ribbon count - CANCEL exits
import app
import math
from events.input import Buttons, BUTTON_TYPES
from system.eventbus import eventbus
from system.scheduler.events import RequestForegroundPushEvent

# ------------------------------ tweak me -------------------------------------
# Drag a number to change it. Double-click it (or tap it on a phone) for a slider.
# A "MIN<n<MAX" note sets the slider's range.
RIBBONS    = 3      # starting count, wrapped into the button limits; try 6 1<n<12
R_MIN, R_MAX = 2, 6  # button limits; either order works; try 1, 9 1<a<12 1<b<12
ANCHORS    = 7      # anchor points per ribbon; try 4 (angular) or 12 2<n<16
SWAY       = 70.0   # vertical swing in px; try 110.0 0<n<160
SWAY_SPEED = 0.8    # speed of the broad swing; try 2.0 (frantic) 0<n<4
TWIST      = 0.9    # wave turn between neighbouring anchors; try 0.1 or 3.0 0<n<4
WOBBLE     = 20.0   # size of the gentler second wave; try 45.0 0<n<80
WOBBLE_SPEED = 0.35 # speed of the gentler wave; try 1.4 for restless curls 0<n<4
SIDE_SWAY  = 12.0   # sideways breathing in px; 0 pins anchors in place 0<n<40
THICKNESS  = 2.5    # ribbon width in px; try 6.0 (chunky) 0<n<12
GLOW       = 0.85   # ribbon opacity; try 0.40 (misty) 0<n<1
PALETTE    = ((0.3, 0.8, 1.0), (1.0, 0.4, 0.7), (0.6, 1.0, 0.5),
              (1.0, 0.8, 0.3), (0.7, 0.5, 1.0))  # sky, pink, mint, gold, lilac

SPAN = 216.0 / max(1, ANCHORS - 1)   # spacing that carries anchors across the screen

# ------------------------------ the drift ------------------------------------

def anchor_points(t, phase):
    # Where are this ribbon's anchor points right now?
    pts = []
    for i in range(ANCHORS):
        y = (math.sin(t * SWAY_SPEED + i * TWIST + phase) * SWAY
             + math.sin(t * WOBBLE_SPEED + i) * WOBBLE)
        # A quieter sideways wave lets the anchor spacing breathe as well.
        x = -108 + i * SPAN + math.cos(t * 0.5 + i * 1.3 + phase) * SIDE_SWAY
        pts.append((x, y))
    return pts


class Ribbons(app.App):
    """Drift the anchors and thread a smooth ribbon through each set."""

    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False    # Have we taken the screen yet?
        self.t = 0.0       # seconds since start
        self.shift = 0     # how far the buttons have walked from RIBBONS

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
        if b.get(BUTTON_TYPES["RIGHT"]):
            b.clear()
            self.shift += 1
        if b.get(BUTTON_TYPES["LEFT"]):
            b.clear()
            self.shift -= 1
        return True

    def draw(self, ctx):
        ctx.save()
        ctx.rgb(0, 0, 0).rectangle(-120, -120, 240, 240).fill()
        # Wrap the button offset between the two limits, whichever comes first.
        lo, hi = min(R_MIN, R_MAX), max(R_MIN, R_MAX)
        count = lo + (RIBBONS - lo + self.shift) % (hi - lo + 1)
        ctx.line_width = THICKNESS
        for r in range(count):
            phase = r * (6.28318 / count)   # Spread copies evenly around the wave.
            pts = anchor_points(self.t, phase)
            colour = PALETTE[r % len(PALETTE)]
            ctx.rgba(colour[0], colour[1], colour[2], GLOW)
            ctx.move_to(pts[0][0], pts[0][1])
            for i in range(1, ANCHORS - 1):
                # Bend toward this anchor, then glide through the next midpoint.
                mid_x = (pts[i][0] + pts[i + 1][0]) / 2.0
                mid_y = (pts[i][1] + pts[i + 1][1]) / 2.0
                ctx.quad_to(pts[i][0], pts[i][1], mid_x, mid_y)
            ctx.line_to(pts[ANCHORS - 1][0], pts[ANCHORS - 1][1])
            ctx.stroke()
        ctx.restore()


__app_export__ = Ribbons

# ------------------------------ try this --------------------------------------
# - Push SWAY to 110.0 and THICKNESS to 6.0 for bold ribbons that fill the badge.
# - Set WOBBLE to 0.0 for one clean, repeating braid. Ease it back up and watch
#   the pattern loosen into a lazy drift.
# - Lower TWIST to 0.1 for long, lazy arcs or raise it to 3.0 for cheerful
#   scribbles. Set SIDE_SWAY to 0.0 if you want their spacing to stay perfectly
#   neat.
