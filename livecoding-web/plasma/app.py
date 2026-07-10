# plasma (9) -- Plasma tiles. Four drifting sine waves wash colour across a
# tile grid: classic demoscene plasma without a per-pixel framebuffer.
#
# HOW IT WORKS
#   Every frame, each tile asks, "How hot am I right now?" Four sine waves
#   provide the answer: one travels across the screen, one down it, one on a
#   diagonal, and one ripples out from the centre. Where their crests gather,
#   a tile glows hot; where the waves cancel, it cools. A palette turns that
#   shifting field of heat into colour -- and that is plasma.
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
OCEAN     = (0.0, 0.3, 0.5)  # ocean's deep-water shade -- press RIGHT, then tap the swatch

TILE = 240.0 / max(GRID, 1)  # px per tile (max() survives a drag to zero)
CENTRE = (GRID - 1) / 2.0    # the spot the ripple wave spreads from

# ------------------------------ the plasma -----------------------------------
# fx and fy describe how far this tile sits from the grid's centre.

def heat(fx, fy, t):
    # Four waves wander at their own pace. The 1.1, 0.7 and 1.7 below are those
    # paces, and each is worth dragging.
    across = math.sin(fx * WAVE_X + t)
    down = math.sin(fy * WAVE_Y - t * 1.1)
    diag = math.sin((fx + fy) * WAVE_DIAG + t * 0.7)
    rings = math.sin(((fx * fx + fy * fy) ** 0.5) * RIPPLE - t * 1.7)
    # Each wave spans -1..1; squeeze their -4..4 sum into 0..1.
    return (across + down + diag + rings + 4.0) / 8.0

# ----------------------------- the palettes ----------------------------------
# A palette maps heat (0 = coldest, 1 = hottest) to colour. Add your own.

def fire(v):
    # Embers: red wakes first, green joins later to make orange, blue just glints.
    return (v * 1.6, v * 1.4 - 0.4, v * 0.6 - 0.4)

def ocean(v):
    # Deep water rises to pale foam; OCEAN above sets the darkest shade.
    return (OCEAN[0] + v * 0.2, OCEAN[1] + v * 0.6, OCEAN[2] + v * 0.5)

def rainbow(v):
    # Three sines, a third-turn apart, travel around the whole colour wheel.
    a = v * 6.28318
    return (0.5 + 0.5 * math.sin(a),
            0.5 + 0.5 * math.sin(a + 2.09),
            0.5 + 0.5 * math.sin(a + 4.19))

PALETTES = (fire, ocean, rainbow)


class Plasma(app.App):
    """Combine four travelling waves and map their heat through a palette."""

    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False        # Have we taken the screen yet?
        self.t = 0.0           # Plasma clock, in seconds.
        self.pal = 0           # Currently selected palette.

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
            self.pal = (self.pal + step) % len(PALETTES)
        return True

    def draw(self, ctx):
        ctx.save()
        ctx.rgb(0, 0, 0).rectangle(-120, -120, 240, 240).fill()
        palette = PALETTES[self.pal % len(PALETTES)]
        t = self.t
        for gy in range(GRID):
            y = -120 + gy * TILE
            fy = gy - CENTRE
            for gx in range(GRID):
                r, g, bl = palette(heat(gx - CENTRE, fy, t))
                # Clamp to 0..1. Fire overshoots deliberately, while the real
                # badge's display pipeline behaves strangely outside the range.
                ctx.rgb(max(0.0, min(1.0, r)),
                        max(0.0, min(1.0, g)),
                        max(0.0, min(1.0, bl)))
                # The extra 0.6 overlaps each tile slightly, hiding fine seams.
                ctx.rectangle(-120 + gx * TILE, y, TILE + 0.6, TILE + 0.6).fill()
        ctx.restore()


__app_export__ = Plasma

# ------------------------------ try this --------------------------------------
# - Set WAVE_X, WAVE_Y and WAVE_DIAG to 0.0. The travelling waves fall flat,
#   leaving a pure bullseye to pulse out from the centre.
# - In heat(), lower the ring wave's 1.7 to 0.0. Its rings freeze while the
#   other three waves continue sliding through them.
# - Add a palette:  def mint(v): return (v * 0.3, v, v * 0.7)
#   Put it in PALETTES, then press RIGHT until the screen turns minty.
