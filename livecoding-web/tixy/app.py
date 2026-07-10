# tixy (1) -- Tixy dot field. One tiny formula animates a 16x16 grid: its sign
# chooses warm or cool, and its magnitude chooses each dot's size.
#
# HOW IT WORKS
#   Every frame, each dot asks one little formula, "What should I look like?"
#   The formula receives the time t, dot number i, column x and row y, then
#   answers with a number:
#       positive -> warm colour      negative -> cool colour
#       magnitude below VISIBLE -> hidden    magnitude 1 or more -> biggest dot
#   DOT_FILL sets that biggest size. That is the whole machine: five formulas
#   are waiting below, and there is room to write your own.
#
# Credits:   tixy.land by Martin Kleppe (@aemkei) -- https://tixy.land
#
# BUTTONS   LEFT/RIGHT previous/next formula - DOWN/UP slower/faster - CANCEL exits
import app
import math
from events.input import Buttons, BUTTON_TYPES
from system.eventbus import eventbus
from system.scheduler.events import RequestForegroundPushEvent

# ------------------------------ tweak me -------------------------------------
# Drag a number to change it. Double-click it (or tap it on a phone) for a slider.
# A "MIN<n<MAX" note sets the slider's range; a/b/c select values in a tuple.
GRID     = 16                  # dots per side; 8 is chunky, 24 works hard 4<n<24
SPACING  = 13.0                # px between dot centres; bigger feels airier 6<n<24
DOT_MIN  = 1.5                 # radius of the smallest visible dot 0<n<6
DOT_FILL = 0.46                # largest-dot radius as a share of spacing 0.1<n<0.5
VISIBLE  = 0.08                # formula values below this stay hidden 0<n<0.5
WARM     = (1.0, 0.55, 0.15)   # colour for positive values (amber) -- tap the swatch
COOL     = (0.2, 0.55, 1.0)    # colour for negative values (sky blue)

# ----------------------------- the formulas ----------------------------------
# A formula receives (t, i, x, y): t is time in seconds, x/y are the column and
# row (0..GRID-1), and i is the dot number. Values outside -1..1 are clipped
# when drawn. Edit one, break one, then add one of your own.

def waves(t, i, x, y):
    # Two ripples slide across each other, one along each axis.
    return math.sin(t + x * 0.6) + math.cos(t * 0.9 + y * 0.6)

def spin(t, i, x, y):
    # Every dot pulses a moment after its neighbour, making a rolling shimmer.
    return math.sin(t * 2 + i * 0.15)

def ripple(t, i, x, y):
    # Rings spread from one point, like ripples from a stone dropped in water.
    centre = (GRID - 1) / 2.0
    d = ((x - centre) ** 2 + (y - centre) ** 2) ** 0.5
    return math.sin(d * 0.9 - t * 2.2)

def plaid(t, i, x, y):
    # Horizontal waves multiplied by vertical waves become woven cloth.
    return math.sin(x * 0.7 - t) * math.cos(y * 0.7 - t * 1.3)

def bloom(t, i, x, y):
    # A disc opens and closes with a slow heartbeat.
    centre = (GRID - 1) / 2.0
    d = ((x - centre) ** 2 + (y - centre) ** 2) ** 0.5
    return 3.2 - d + math.sin(t) * 2.4

# --------------------------- pick the live one -------------------------------
# Click a name to run it: the badge switches instantly, without restarting.
# On a real badge, LEFT/RIGHT cycle through the choices. Each choice is one
# assignment below; uncomment the one you want, or edit its formula above.
LIVE = waves      #: waves
# LIVE = spin     #: spin
# LIVE = ripple   #: ripple
# LIVE = plaid    #: plaid
# LIVE = bloom    #: bloom

ORDER = (waves, spin, ripple, plaid, bloom)   # what LEFT/RIGHT cycle on a badge


class Tixy(app.App):
    """Keep time, ask the live formula, and turn its answers into dots."""

    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False            # Have we taken the screen yet?
        self.t = 0.0               # seconds since start, scaled by speed
        self.formula = LIVE        # The live formula selected above.
        self.speed = 1.0
        # Work out every screen position once, rather than once per frame.
        origin = -(GRID - 1) * SPACING / 2.0   # Centre the grid.
        self.cells = [(origin + x * SPACING, origin + y * SPACING, x, y)
                      for y in range(GRID) for x in range(GRID)]

    # Carry time and speed across live edits, but not the formula. That lets a
    # click on a new formula swap it in immediately.
    __live_state__ = ("t", "speed")

    def update(self, delta):
        if not self.fg:
            eventbus.emit(RequestForegroundPushEvent(self))
            self.fg = True
        self.t += (delta / 1000.0) * self.speed
        b = self.button_states
        if b.get(BUTTON_TYPES["CANCEL"]):
            b.clear()
            self.minimise()
            return False
        if b.get(BUTTON_TYPES["RIGHT"]) or b.get(BUTTON_TYPES["LEFT"]):
            step = 1 if b.get(BUTTON_TYPES["RIGHT"]) else -1
            b.clear()
            here = ORDER.index(self.formula) if self.formula in ORDER else 0
            self.formula = ORDER[(here + step) % len(ORDER)]
        if b.get(BUTTON_TYPES["UP"]):
            b.clear()
            self.speed = min(4.0, self.speed * 1.5)
        if b.get(BUTTON_TYPES["DOWN"]):
            b.clear()
            self.speed = max(0.15, self.speed / 1.5)
        return True

    def draw(self, ctx):
        ctx.save()
        ctx.rgb(0, 0, 0).rectangle(-120, -120, 240, 240).fill()
        formula = self.formula
        dot_max = max(DOT_MIN, SPACING * DOT_FILL)  # Largest dots never shrink.
        for (px, py, x, y) in self.cells:
            value = formula(self.t, y * GRID + x, x, y)
            size = abs(value)
            if size < VISIBLE:            # Too small to see, so skip it.
                continue
            if size > 1.0:
                size = 1.0
            colour = WARM if value > 0 else COOL
            ctx.rgba(colour[0], colour[1], colour[2], 0.35 + 0.65 * size)
            ctx.arc(px, py, DOT_MIN + size * (dot_max - DOT_MIN),
                    0, 6.2832, True).fill()
        ctx.rgb(0.7, 0.7, 0.7)
        ctx.font_size = 16
        ctx.text_align = ctx.CENTER
        ctx.move_to(0, 112).text(formula.__name__)
        ctx.restore()


__app_export__ = Tixy

# ------------------------------ try this --------------------------------------
# - Lower VISIBLE to 0.01 for a mist of tiny answers, or raise it to 0.3 so only
#   each formula's strongest beats make it onto the screen.
# - In waves(), change math.cos to math.sin. Then try math.tan and enjoy the chaos.
# - Add your own formula:  def stripes(t, i, x, y): return math.sin(x - t * 3)
#   Give it a "# LIVE = stripes  #: stripes" picker line, then click its name.
