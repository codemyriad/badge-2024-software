# plasma (9) -- Plasma tiles. Four drifting sine waves add up to paint a 16x16
# tile grid -- the classic demoscene plasma, no per-pixel framebuffer needed.
# LEARN 9/15: Add simple waves; superposition turns their values into a field.
#
# HOW IT WORKS
#   Every frame, each tile asks one question: "how hot am I right now?"
#   The answer is four sine waves added together: one runs across the
#   screen, one runs down, one slants diagonally, one ripples out from the
#   centre. Where crests pile up a tile glows hot; where waves cancel it
#   goes cold. A palette turns hot-and-cold into colour -- that's plasma.
#
# BUTTONS   LEFT/RIGHT swap palette - CANCEL exits
import app
import math
from events.input import Buttons, BUTTON_TYPES
from system.eventbus import eventbus
from system.scheduler.events import RequestForegroundPushEvent

# ------------------------------ tweak me -------------------------------------
# Drag a number to change it (double-click, or tap on a phone, for a slider);
# the "MIN<n<MAX" notes set each slider's range.
GRID      = 16               # 4<n<24  tiles/side: 8 chunky, 16 = 256, 24 = 576/slower
SPEED     = 1.0              # 0<n<5   time multiplier: 0 freeze, 0.3 lava, 3 boiling
WAVE_X    = 0.6              # 0<n<2   horizontal phase, rad/column: 0 flat, 1.5 tight
WAVE_Y    = 0.7              # 0<n<2   vertical phase, rad/row: 0 flat, 1.5 tight
WAVE_DIAG = 0.45             # 0<n<2   diagonal phase, rad/cell: 0 flat, 1.5 stripes
RIPPLE    = 0.7              # 0<n<3   radial phase, rad/cell: 0 flat, 2 bullseye
OCEAN     = (0.0, 0.3, 0.5)  # deep-water RGB (each 0..1); (0, .6, .4) = green sea

# ------------------------------ try this --------------------------------------
# - set WAVE_X, WAVE_Y and WAVE_DIAG to 0.0: remove three terms; only rings remain
# - set the rings term's 1.7 time rate to 0.0: frozen rings plus three moving waves
# - add `def mint(v): return (v * .3, v, v * .7)` to PALETTES: same values,
#   different mapping from scalar heat to visible colour

TILE = 240.0 / max(GRID, 1)  # px per tile (max() survives a drag to zero)
CENTRE = (GRID - 1) / 2.0    # the spot the ripple wave spreads from

# ------------------------------ the plasma -----------------------------------
# fx/fy = how far this tile sits from the centre of the grid.

def heat(fx, fy, t):
    # four waves, each wandering at its own pace
    # (the 1.1 / 0.7 / 1.7 are those paces -- fun to drag)
    across = math.sin(fx * WAVE_X + t)
    down = math.sin(fy * WAVE_Y - t * 1.1)
    diag = math.sin((fx + fy) * WAVE_DIAG + t * 0.7)
    rings = math.sin(((fx * fx + fy * fy) ** 0.5) * RIPPLE - t * 1.7)  # 0<n<4 rad/s
    # each wave is -1..1, so the sum is -4..4 -> squeeze it into 0..1
    return (across + down + diag + rings + 4.0) / 8.0

# ----------------------------- the palettes ----------------------------------
# A palette turns heat (0 = coldest, 1 = hottest) into a colour. Add your own.

def fire(v):
    # embers: red wakes up first, green joins later (making orange), blue barely
    return (v * 1.6, v * 1.4 - 0.4, v * 0.6 - 0.4)

def ocean(v):
    # deep water rising to pale foam; OCEAN above sets the darkest shade
    return (OCEAN[0] + v * 0.2, OCEAN[1] + v * 0.6, OCEAN[2] + v * 0.5)

def rainbow(v):
    # three sines a third of a turn apart walk the whole colour wheel
    a = v * 6.28318
    return (0.5 + 0.5 * math.sin(a),
            0.5 + 0.5 * math.sin(a + 2.09),
            0.5 + 0.5 * math.sin(a + 4.19))

PALETTES = (fire, ocean, rainbow)


class Plasma(app.App):
    """Keep time, listen for palette swaps, paint the tile grid."""

    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False        # have we taken the screen yet?
        self.t = 0.0           # plasma clock, in seconds
        self.pal = 0           # which palette is live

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
            b.clear()
            self.pal = (self.pal + 1) % len(PALETTES)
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
                # clamp to 0..1 -- fire runs past the ends on purpose,
                # and real badge glass does strange things beyond 1.0
                ctx.rgb(max(0.0, min(1.0, r)),
                        max(0.0, min(1.0, g)),
                        max(0.0, min(1.0, bl)))
                # +0.6 makes each tile overlap a hair, hiding hairline seams
                ctx.rectangle(-120 + gx * TILE, y, TILE + 0.6, TILE + 0.6).fill()
        ctx.restore()


__app_export__ = Plasma
