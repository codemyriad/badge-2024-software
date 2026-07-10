# ledring (10) -- Two rings, one clock. Twelve dots on the glass mirror the
# twelve bezel LEDs, and a shared clock keeps both rings moving together.
#
# HOW IT WORKS
#   The badge has twelve LEDs around its rim. Each frame, we use one clock to
#   make twelve colours, then send every colour to two places: a physical LED
#   and the screen dot at its matching angle. Both rings receive the same
#   values, so glass and bezel stay perfectly aligned. A system service normally
#   owns the LEDs; we borrow the ring and return it when the app exits.
#
# BUTTONS   LEFT/RIGHT previous/next pattern - CANCEL exits
import app
import math
from events.input import Buttons, BUTTON_TYPES
from system.eventbus import eventbus
from system.scheduler.events import RequestForegroundPushEvent
from system.patterndisplay.events import PatternDisable, PatternEnable
from tildagonos import tildagonos

TAU = 6.28318

# ------------------------------ tweak me -------------------------------------
# Drag a number to change it. Double-click it (or tap it on a phone) for a slider.
# A "MIN<n<MAX" note sets the slider's range.
SPEED = 1.6                 # comet speed in LEDs/sec; race it at 5.0 -6<n<6
TAIL = 3.5                  # LEDs the tail fades over; try 1.5 (spark) or 6.0 0<n<16
RING = 88                   # on-screen ring radius; pull it in to 60 0<n<120
DOT_MIN = 9                 # dark LED dot radius; try 4 0<n<20
DOT_GROW = 6                # extra radius at full brightness; try 14 (blobby) 0<n<20
PULSE_RATE = 3.0            # pulse speed in radians/sec; calm it to 1.0 0<n<6
PULSE_TWIST = 0.0           # phase twist per LED; try 0.5 for a chasing wave 0<n<2
PULSE_LOW = 0.15            # dimmest point of each pulse; 0.8 barely shimmers 0<n<1
SPIN = 0.2                  # rainbow turns/sec; try -0.2 to reverse -1<n<1
RAINBOW_TURNS = 1.0         # colour-wheel laps around the ring; try 2.0 for stripes 0<n<4
COMET = (1.0, 0.6, 0.1)     # comet colour (amber); icy: (0.2, 0.6, 1.0)
PULSE = (0.1, 1.0, 1.0)     # pulse colour (teal); warm: (1.0, 0.4, 0.1)


def hue(h):
    # Walk 0..1 around the six edges of the colour wheel, then wrap back to red.
    h = h % 1.0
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


def led_angle(i):
    # LED 1 sits at the top; each following LED is 1/12 turn clockwise.
    return -math.pi / 2 + i * (TAU / 12)


class Ledring(app.App):
    """Turn one clock into twelve colours shared by the LEDs and screen."""

    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False        # Have we taken the screen and LEDs yet?
        self.t = 0.0           # The shared clock: seconds since start.
        self.mode = 0          # 0 comet, 1 pulse, 2 rainbow

    def update(self, delta):
        if not self.fg:
            eventbus.emit(RequestForegroundPushEvent(self))
            eventbus.emit(PatternDisable())   # Borrow the LED ring.
            self.fg = True
        self.t += delta / 1000.0
        b = self.button_states
        if b.get(BUTTON_TYPES["CANCEL"]):
            b.clear()
            eventbus.emit(PatternEnable())    # Give the LED ring back.
            self.minimise()
            return False
        if b.get(BUTTON_TYPES["RIGHT"]) or b.get(BUTTON_TYPES["LEFT"]):
            step = 1 if b.get(BUTTON_TYPES["RIGHT"]) else -1
            b.clear()
            self.mode = (self.mode + step) % 3
        return True

    def ring_colours(self):
        # Turn one clock into twelve 0..1 (r,g,b) colours and a comet position.
        t = self.t
        head = (t * SPEED) % 12               # Comet position, in LED numbers.
        travel = 1 if SPEED >= 0 else -1       # Which way the comet is moving.
        tail = max(0.001, TAIL)                # Stay safe if TAIL is dragged to 0.
        out = []
        for i in range(12):
            if self.mode == 0:                        # comet
                d = ((head - i) * travel) % 12  # Distance behind the moving head.
                f = max(0.0, 1.0 - d / tail)    # Fade towards the tip of the tail.
                out.append((f * COMET[0], f * COMET[1], f * COMET[2]))
            elif self.mode == 1:                      # pulse
                # Every LED breathes together; raise PULSE_TWIST to make a wave.
                wave = math.sin(t * PULSE_RATE - i * PULSE_TWIST)
                f = PULSE_LOW + (1.0 - PULSE_LOW) * (0.5 + 0.5 * wave)
                out.append((PULSE[0] * f, PULSE[1] * f, PULSE[2] * f))
            else:                                     # rainbow
                # RAINBOW_TURNS decides how many colour-wheel laps fit around.
                h = i / 12.0 * RAINBOW_TURNS + t * SPIN
                out.append(hue(h))
        return out, head

    def draw(self, ctx):
        ctx.save()
        ctx.rgb(0, 0, 0).rectangle(-120, -120, 240, 240).fill()
        cols, head = self.ring_colours()
        for i in range(12):
            r, g, bl = cols[i]
            # Send the same colour to the physical LED and its screen dot.
            tildagonos.leds[i + 1] = (int(r * 255), int(g * 255), int(bl * 255))
            a = led_angle(i)
            x = RING * math.cos(a)
            y = RING * math.sin(a)
            ctx.rgb(max(0.0, min(1.0, r)), max(0.0, min(1.0, g)),
                    max(0.0, min(1.0, bl)))
            bright = (r + g + bl) / 3.0       # A brighter LED gets a bigger dot.
            ctx.arc(x, y, DOT_MIN + DOT_GROW * bright, 0, TAU, True).fill()
        tildagonos.leds.write()
        if self.mode == 0:
            # A hand marks the comet head on the glass.
            a = led_angle(head)
            ctx.line_width = 3
            ctx.rgb(0.9, 0.9, 0.9)
            ctx.move_to(0, 0).line_to(RING * 0.7 * math.cos(a),
                                      RING * 0.7 * math.sin(a)).stroke()
        ctx.rgb(0.6, 0.6, 0.6)
        ctx.font_size = 15
        ctx.text_align = ctx.CENTER
        ctx.move_to(0, 4).text(("comet", "pulse", "rainbow")[self.mode % 3])
        ctx.restore()


__app_export__ = Ledring

# ------------------------------ try this --------------------------------------
# - In pulse mode, raise PULSE_TWIST towards 0.5 and PULSE_LOW towards 0.6. A
#   gentle wave chases itself around the ring without ever going dark.
# - In rainbow mode, set RAINBOW_TURNS to 2.0: two complete rainbows wrap around
#   the LEDs. Set SPIN negative and both bands flow backwards.
# - In comet mode, make SPEED negative (-1.6). Comet, pointer, and LEDs all
#   reverse together because all three read the same clock.
