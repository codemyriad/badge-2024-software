# timescope (15) -- Multiplication circle. As one number slowly changes,
# straight chords fold themselves into cardioids, flowers and delicate knots.
#
# HOW IT WORKS
#   Place N pins around a clock face. From each pin i, draw a line to
#   i * MULTIPLIER, wrapping around whenever the result passes N. A multiplier
#   of 2 draws the 2-times table; 3 draws the 3-times table. Let the multiplier
#   drift between whole numbers and the tidy diagram begins to bloom and bend.
#
# See also:  multiplication circles --
#            https://en.wikipedia.org/wiki/Cardioid#Cardioid_as_envelope_of_a_pencil_of_lines
#
# BUTTONS   LEFT/RIGHT table - DOWN/UP speed - CONFIRM pin count - CANCEL exits
import app
import math
from events.input import Buttons, BUTTON_TYPES
from system.eventbus import eventbus
from system.scheduler.events import RequestForegroundPushEvent
from system.patterndisplay.events import PatternDisable, PatternEnable
from tildagonos import tildagonos

# ------------------------------ tweak me -------------------------------------
# Drag a number to change it. Double-click it (or tap it on a phone) for a slider.
# A "MIN<n<MAX" note sets the slider's range.
DOTS    = (72, 108, 144)          # pins around the circle; 144 is still badge-friendly
SPEEDS  = (0.0, 0.16, 0.36, 0.72) # multiplier change per second; 0.0 pauses
RADIUS  = 104.0                   # keeps chord endpoints inside the round crop
ECHOES  = (0.18, 0.07, 0.0)       # older multipliers become an instant motion trail
TAU     = 6.2831853


def hue(h):
    # Travel from 0 to 1 around the colour wheel, then wrap back to red.
    h = (h % 1.0) * 6.0
    i = int(h)
    f = h - i
    return ((1.0, f, 0.0), (1.0 - f, 1.0, 0.0), (0.0, 1.0, f),
            (0.0, 1.0 - f, 1.0), (f, 0.0, 1.0), (1.0, 0.0, 1.0 - f))[i % 6]


def point(turns, radius=RADIUS):
    a = turns * TAU
    return math.cos(a) * radius, math.sin(a) * radius


class Timescope(app.App):
    """Animate a times-table circle and echo its colours on the 12 LEDs."""

    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False
        self.t = 0.0              # The drifting part of the multiplier.
        self.shift = 0.0          # Button-controlled jumps between whole tables.
        self.dot_mode = 1         # DOTS[1] = 108
        self.speed_mode = 1       # SPEEDS[1] gives a slow drift.
        self.rebuild()

    def rebuild(self):
        n = DOTS[self.dot_mode]
        self.pins = [point(i / n) for i in range(n)]
        self.dot_step = max(1, n // 72)  # Thin the rim dots as pin counts rise.

    def multiplier(self):
        return 2.0 + self.shift + self.t

    def update(self, delta):
        if not self.fg:
            eventbus.emit(RequestForegroundPushEvent(self))
            eventbus.emit(PatternDisable())      # Borrow the LED ring.
            self.fg = True

        b = self.button_states
        if b.get(BUTTON_TYPES["CANCEL"]):
            b.clear()
            eventbus.emit(PatternEnable())       # Hand the ring back.
            self.minimise()
            return False

        if b.get(BUTTON_TYPES["RIGHT"]):
            b.clear()
            self.shift += 1.0                    # Next exact times table.
            self.t = 0.0
        if b.get(BUTTON_TYPES["LEFT"]):
            b.clear()
            self.shift -= 1.0                    # Previous exact times table.
            self.t = 0.0
        if b.get(BUTTON_TYPES["UP"]):
            b.clear()
            self.speed_mode = min(len(SPEEDS) - 1, self.speed_mode + 1)
        if b.get(BUTTON_TYPES["DOWN"]):
            b.clear()
            self.speed_mode = max(0, self.speed_mode - 1)
        if b.get(BUTTON_TYPES["CONFIRM"]):
            b.clear()
            self.dot_mode = (self.dot_mode + 1) % len(DOTS)
            self.rebuild()

        self.t += delta / 1000.0 * SPEEDS[self.speed_mode]
        self.light_ring()
        return True

    def light_ring(self):
        m = self.multiplier()
        for i in range(1, 13):
            glow = 0.25 + 0.75 * (0.5 + 0.5 * math.sin(m * TAU + i * 0.65))
            glow = glow * glow
            r, g, b = hue(i / 12 + m * 0.04)
            tildagonos.leds[i] = (int(r * 255 * glow),
                                  int(g * 255 * glow),
                                  int(b * 255 * glow))
        tildagonos.leds.write()

    def draw_chords(self, ctx, multiplier, alpha, width):
        n = len(self.pins)
        ctx.line_width = width
        for i in range(n):
            x1, y1 = self.pins[i]
            x2, y2 = point(((i * multiplier) % n) / n)
            r, g, b = hue(i / n + multiplier * 0.03)
            ctx.rgba(r, g, b, alpha)
            ctx.move_to(x1, y1).line_to(x2, y2).stroke()

    def draw(self, ctx):
        ctx.save()
        ctx.rgb(0, 0, 0).rectangle(-120, -120, 240, 240).fill()

        m = self.multiplier()
        ctx.line_width = 1.0
        ctx.rgba(0.12, 0.12, 0.16, 1.0).arc(0, 0, RADIUS, 0, TAU, True).stroke()

        for e, lag in enumerate(ECHOES):
            age = (e + 1) / len(ECHOES)
            self.draw_chords(ctx, m - lag, 0.09 + 0.32 * age * age, 0.55 + age)

        for i in range(0, len(self.pins), self.dot_step):
            r, g, b = hue(i / len(self.pins) + m * 0.03)
            ctx.rgba(r, g, b, 0.85)
            ctx.arc(self.pins[i][0], self.pins[i][1], 1.7, 0, TAU, True).fill()

        ctx.rgb(0.72, 0.72, 0.78)
        ctx.font_size = 16
        ctx.text_align = ctx.CENTER
        ctx.move_to(0, 112).text("%d pins  x %.2f" % (len(self.pins), m))
        ctx.restore()


__app_export__ = Timescope

# ------------------------------ try this --------------------------------------
# - Press DOWN until the motion pauses, then tap RIGHT for 3x, 4x, 5x... Each
#   whole table has a character of its own.
# - Set DOTS to (12, 24, 144). The first two make the clock-face idea wonderfully
#   clear before the final one fills in all the detail.
# - Set ECHOES = (0.0,) for the crisp look of a maths diagram.
