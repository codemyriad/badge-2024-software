# plasma (9) -- Plasma tiles. Four drifting sine waves wash colour across a
# tile grid: classic demoscene plasma without a per-pixel framebuffer.
#
# HOW IT WORKS
#   Every frame, each tile asks, "How hot am I right now?" Four sine waves
#   provide the answer: one travels across the screen, one down it, one on a
#   diagonal, and one ripples out from the centre. Where their crests gather,
#   a tile glows hot; where the waves cancel, it cools. A row of editable colour
#   stops turns that shifting heat into a palette -- and that is plasma.
#
# See also:  the plasma effect -- https://en.wikipedia.org/wiki/Plasma_effect
#
# BUTTONS   LEFT/RIGHT previous/next palette - CANCEL exits
import app
import math
from events.input import Buttons, BUTTON_TYPES
from system.eventbus import eventbus
from system.scheduler.events import RequestForegroundPushEvent

# ------------------------------ tweak me -------------------------------------
# Drag a number to change it. Double-click it (or tap it on a phone) for a slider.
# A "MIN<n<MAX" note sets the slider's range.
GRID      = 16               # tiles per side; try 8 for chunks; 24 taxes the badge 4<n<24
SPEED     = 1.0              # animation speed; try 0.3 for drifting or 3.0 for boiling 0<n<5
WAVE_X    = 0.6              # horizontal wave frequency; try 0.2 for broad bands 0<n<2
WAVE_Y    = 0.7              # vertical wave frequency; try 0.0 to flatten it 0<n<2
WAVE_DIAG = 0.45             # diagonal wave frequency; try 1.5 for stripes 0<n<2
RIPPLE    = 0.7              # radial wave frequency; try 2.0 for a tight bullseye 0<n<3
DRIFT_Y   = 1.1              # vertical wave travel speed; negative reverses -3<n<3
DRIFT_DIAG = 0.7             # diagonal wave travel speed; negative reverses -3<n<3
DRIFT_RIPPLE = 1.7           # ring travel speed; 0.0 freezes the rings -3<n<3

# Each palette runs from cold to middle to hot. Tap any swatch to repaint it.
FIRE = ((0.0, 0.0, 0.0),
        (0.8, 0.3, 0.0),
        (1.0, 1.0, 0.2))
OCEAN = ((0.0, 0.3, 0.5),
         (0.1, 0.6, 0.75),
         (0.2, 0.9, 1.0))
RAINBOW = ((1.0, 0.2, 0.2),
           (1.0, 0.85, 0.1),
           (0.1, 0.9, 0.45),
           (0.2, 0.55, 1.0),
           (0.85, 0.2, 1.0))

# Click a palette to switch it live. LEFT/RIGHT cycle these choices on a badge.
PALETTE = FIRE      #: fire
# PALETTE = OCEAN   #: ocean
# PALETTE = RAINBOW #: rainbow
PALETTES = (FIRE, OCEAN, RAINBOW)

TILE = 240.0 / max(GRID, 1)  # px per tile (max() survives a drag to zero)
CENTRE = (GRID - 1) / 2.0    # the spot the ripple wave spreads from

# ------------------------------ the plasma -----------------------------------
# fx and fy describe how far this tile sits from the grid's centre.

def heat(fx, fy, t):
    # Four waves wander at their own frequencies and travel speeds.
    across = math.sin(fx * WAVE_X + t)
    down = math.sin(fy * WAVE_Y - t * DRIFT_Y)
    diag = math.sin((fx + fy) * WAVE_DIAG + t * DRIFT_DIAG)
    rings = math.sin(((fx * fx + fy * fy) ** 0.5) * RIPPLE - t * DRIFT_RIPPLE)
    # Each wave spans -1..1; squeeze their -4..4 sum into 0..1.
    return (across + down + diag + rings + 4.0) / 8.0

# ----------------------------- the palette -----------------------------------

def colour_ramp(v, stops):
    # Find the two neighbouring colour stops and blend between them.
    position = max(0.0, min(1.0, v)) * (len(stops) - 1)
    left = min(len(stops) - 2, int(position))
    mix = position - left
    a, b = stops[left], stops[left + 1]
    return (a[0] + (b[0] - a[0]) * mix,
            a[1] + (b[1] - a[1]) * mix,
            a[2] + (b[2] - a[2]) * mix)


class Plasma(app.App):
    """Combine four travelling waves and map their heat through a palette."""

    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False        # Have we taken the screen yet?
        self.t = 0.0           # Plasma clock, in seconds.
        self.palette = PALETTE  # The live palette selected above.

    # Keep time across live edits, but let a clicked palette take effect.
    __live_state__ = ("t",)

    def update(self, delta):
        if not self.fg:
            eventbus.emit(RequestForegroundPushEvent(self))
            self.fg = True
        self.t += (delta / 1000.0) * SPEED
        b = self.button_states
        if b.get(BUTTON_TYPES["CANCEL"]):
            b.clear()
            self.minimise()
            return False
        if b.get(BUTTON_TYPES["RIGHT"]) or b.get(BUTTON_TYPES["LEFT"]):
            step = 1 if b.get(BUTTON_TYPES["RIGHT"]) else -1
            b.clear()
            here = PALETTES.index(self.palette) if self.palette in PALETTES else 0
            self.palette = PALETTES[(here + step) % len(PALETTES)]
        return True

    def draw(self, ctx):
        ctx.save()
        ctx.rgb(0, 0, 0).rectangle(-120, -120, 240, 240).fill()
        t = self.t
        for gy in range(GRID):
            y = -120 + gy * TILE
            fy = gy - CENTRE
            for gx in range(GRID):
                r, g, bl = colour_ramp(heat(gx - CENTRE, fy, t), self.palette)
                ctx.rgb(r, g, bl)
                # The extra 0.6 overlaps each tile slightly, hiding fine seams.
                ctx.rectangle(-120 + gx * TILE, y, TILE + 0.6, TILE + 0.6).fill()
        ctx.restore()


__app_export__ = Plasma

# ------------------------------ try this --------------------------------------
# - Click ocean above, then tap any of its three swatches. The whole plasma
#   repaints itself while it keeps moving.
# - Set WAVE_X, WAVE_Y and WAVE_DIAG to 0.0. The sliding waves fall flat,
#   leaving a pure bullseye to pulse out from the centre.
# - Set DRIFT_RIPPLE to 0.0. The rings freeze while the other waves flow through.
