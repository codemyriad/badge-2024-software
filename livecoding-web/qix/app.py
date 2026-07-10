# qix (3) -- Qix tracer. Bouncing points weave bright, fading afterimages.
#
# HOW IT WORKS
#   A handful of points fly around inside an invisible box, bouncing off its
#   walls. Every frame, we join them into a closed shape and save a copy. The
#   latest TRAIL copies are drawn from oldest to newest: early ones faint and
#   fine, recent ones bright and bold. FADE_CURVE decides how quickly old shapes
#   disappear. There is no blur trick, just memories politely fading away. The
#   ring of 12 LEDs breathes in the current colour.
#
# See also:  Qix, the 1981 Taito arcade game -- https://en.wikipedia.org/wiki/Qix
#
# BUTTONS   LEFT/RIGHT previous/next palette - CONFIRM cycles 2->3->4 points - CANCEL exits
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
# A "MIN<n<MAX" note sets the slider's range.
TRAIL       = 42                # shapes remembered; 12 is crisp, 80 flows 0<n<100
BOX         = 106               # bounce-box half-width; 60 ties a knot 20<n<120
SPEED_MIN   = 70.0              # slowest new point in px/s; 30.0 drifts 0<n<200
SPEED_MAX   = 110.0             # fastest new point in px/s; 300.0 is frantic 0<n<400
FADE_CURVE  = 2.0               # trail fade; 1.0 is soft, 4.0 is a spark 0.5<n<5
TRAIL_ALPHA = 0.9               # brightness of the newest trail shape 0<n<1
LINE_MIN    = 1.0               # width of the oldest trail line in px 0<n<5
LINE_MAX    = 3.0               # width of the newest trail line in px 0<n<8
HEAD_SIZE   = 3.0               # radius of the bright leading points in px 0<n<10
RAINBOW     = 0.15              # hue turns per second; 0.5 races 0<n<1
LED_WAVE    = 2.0               # LED wave speed; 0.5 is gentle, 6.0 busy 0<n<10
EMBER       = (1.0, 0.4, 0.1)   # second palette: glowing coals -- tap the swatch
ICE         = (0.3, 0.9, 1.0)   # third palette: cold blue


def hue(h):
    # Walk six equal segments of the colour wheel:
    # red -> yellow -> green -> cyan -> blue -> magenta -> red.
    h = (h - int(h)) * 6.0     # which of the six rainbow segments we are in
    i = int(h)
    f = h - i                  # how far into that segment, 0..1
    return ((1.0, f, 0.0), (1.0 - f, 1.0, 0.0), (0.0, 1.0, f),
            (0.0, 1.0 - f, 1.0), (f, 0.0, 1.0), (1.0, 0.0, 1.0 - f))[i % 6]


class Qix(app.App):
    """Bounce a handful of points and let their connected shapes fade away."""

    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False          # Have we taken the screen and LEDs yet?
        self.t = 0.0             # Seconds since launch.
        self.npts = 3            # Number of bouncing points (2..4).
        self.palette = 0         # 0 rainbow, 1 ember, 2 ice
        self.respawn()

    # Preserve button choices and time; trails themselves restart after an edit.
    __live_state__ = ("fg", "t", "npts", "palette")

    def respawn(self):
        # Toss self.npts fresh points into the box, each flying its own way.
        self.pts = []
        for _ in range(self.npts):
            ang = random.uniform(0, 6.28)
            speed = random.uniform(SPEED_MIN, SPEED_MAX)
            self.pts.append([random.uniform(-BOX, BOX),
                             random.uniform(-BOX, BOX),
                             math.cos(ang) * speed, math.sin(ang) * speed])
        self.trail = []          # Remembered shapes; each is a list of (x, y).

    def update(self, delta):
        if not self.fg:
            eventbus.emit(RequestForegroundPushEvent(self))
            eventbus.emit(PatternDisable())      # Borrow the LED ring.
            self.fg = True
        # Live migration restores npts after __init__; respawn to match it.
        if len(self.pts) != self.npts:
            self.respawn()
        dt = delta / 1000.0
        self.t += dt
        b = self.button_states
        if b.get(BUTTON_TYPES["CANCEL"]):
            b.clear()
            eventbus.emit(PatternEnable())       # Hand the ring back.
            self.minimise()
            return False
        if b.get(BUTTON_TYPES["CONFIRM"]):
            b.clear()
            self.npts = 2 + (self.npts - 1) % 3  # 2 -> 3 -> 4 -> back to 2
            self.respawn()
        if b.get(BUTTON_TYPES["RIGHT"]) or b.get(BUTTON_TYPES["LEFT"]):
            step = 1 if b.get(BUTTON_TYPES["RIGHT"]) else -1
            b.clear()
            self.palette = (self.palette + step) % 3
        for p in self.pts:                       # p = [x, y, vx, vy]
            p[0] += p[2] * dt
            p[1] += p[3] * dt
            if p[0] < -BOX or p[0] > BOX:        # Hit a side wall: bounce.
                p[2], p[0] = -p[2], max(-BOX, min(BOX, p[0]))
            if p[1] < -BOX or p[1] > BOX:        # Hit the floor or ceiling.
                p[3], p[1] = -p[3], max(-BOX, min(BOX, p[1]))
        # Remember this frame's shape, then forget the oldest one.
        self.trail.append([(p[0], p[1]) for p in self.pts])
        if len(self.trail) > TRAIL:
            self.trail.pop(0)
        self.light_ring()
        return True

    def head_colour(self):
        # Palette 0 drifts around the rainbow; the others hold one mood.
        if self.palette == 0:
            return hue((self.t * RAINBOW) % 1.0)
        if self.palette == 1:
            return EMBER
        return ICE

    def light_ring(self):
        # The LEDs breathe in the head colour as a wave circles the ring.
        r, g, bl = self.head_colour()
        base = self.t * LED_WAVE                 # wave speed
        for i in range(1, 13):
            glow = 0.35 + 0.65 * (0.5 + 0.5 * math.sin(base + i * 0.52))
            tildagonos.leds[i] = (int(r * 255 * glow), int(g * 255 * glow),
                                  int(bl * 255 * glow))
        tildagonos.leds.write()

    def draw(self, ctx):
        ctx.save()
        ctx.rgb(0, 0, 0).rectangle(-120, -120, 240, 240).fill()
        n = len(self.trail)
        hr, hg, hb = self.head_colour()
        for idx in range(n):
            shape = self.trail[idx]
            age = (idx + 1) / n              # Near 0 = oldest; 1 = right now.
            ctx.line_width = LINE_MIN + (LINE_MAX - LINE_MIN) * age
            ctx.rgba(hr, hg, hb, (age ** FADE_CURVE) * TRAIL_ALPHA)
            hx, hy = shape[0]
            ctx.move_to(hx, hy)
            for (x, y) in shape[1:]:
                ctx.line_to(x, y)
            ctx.line_to(hx, hy)              # Return home to close the loop.
            ctx.stroke()
        ctx.rgb(1, 1, 1)                     # Bright white heads mark "now".
        for (x, y) in self.trail[-1] if self.trail else []:
            ctx.arc(x, y, HEAD_SIZE, 0, 6.2832, True).fill()
        ctx.restore()


__app_export__ = Qix

# ------------------------------ try this --------------------------------------
# - Raise TRAIL to 80 and SPEED_MAX to 300.0. Long ribbons whip around the box.
# - Squeeze BOX down to 40 and the whole dance folds into a knot at mid-screen.
# - Lower FADE_CURVE to 1.0 for a soft, even fade. Raise it to 4.0 and most of
#   the trail vanishes, leaving a bright spark dragging a fine thread.
