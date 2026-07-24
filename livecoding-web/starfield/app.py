# starfield (4) -- Tilt-steered starfield. Stars rush towards you as the badge
# steers their drift; the LED ring points the way you lean.
#
# HOW IT WORKS
#   A star is three numbers: x, y and a depth z running from 1 (far away)
#   towards 0 (right under your nose). Perspective follows an everyday rule:
#   whatever is twice as far away looks half as big, and sits half as far
#   from the centre of your view. draw() applies that rule by dividing x and
#   y by the depth z. While z is large a star huddles near the middle; as z
#   shrinks each frame, the same divide lands it further and further out --
#   growing and brightening on the way (GROW) -- until it whooshes past the
#   glass and restarts at the back. SPREAD sets how widely new stars scatter,
#   ACCEL adds a last-second lunge, and tilting the badge drags the whole
#   field sideways so you can bank through the stars.
#
# See also:  why dividing by distance is exactly perspective (the geometry) --
#            https://en.wikipedia.org/wiki/3D_projection#Perspective_projection
#
# BUTTONS   tilt steers (W/A/S/D in the sim) - DOWN/UP slower/faster - CANCEL exits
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
STARS     = 70              # star count; try 150 (blizzard) or 20 (calm) 0<n<200
SPREAD    = 1.0             # width of the launch cloud; 0.3 is a tight stream 0.1<n<2
FOV       = 90.0            # camera zoom; 40.0 snow globe, 160.0 warp tunnel 20<n<200
TILT_GAIN = 0.6             # steering strength; try 2.0 (twitchy) 0<n<3
SMOOTH    = 0.15            # steering response; 0.02 oil tanker, 0.5 instant 0<n<1
GROW      = 3.0             # how large nearby stars become; try 8.0 0<n<12
STAR_CORE = 0.5             # radius of even the faintest visible star in px 0<n<4
BLUE_TINT = 0.15            # icy highlight; 0.0 white, 0.6 deep space 0<n<1
WARP      = 0.65            # starting speed; 2.0 is hyperspace 0<n<3
ACCEL     = 0.0             # near-star acceleration; 0.0 cruises, 2.0 lunges 0<n<4
STAR      = (1.0, 1.0, 1.0) # base star tint (r,g,b); try (1.0, 0.9, 0.7) for warmth


def read_tilt():
    # The accelerometer reports the pull of gravity in m/s^2. Readings can
    # hiccup on real hardware, and the simulator may omit parts of the API,
    # so either problem falls back to "held flat". A lean of 6 m/s^2 counts
    # as a full-strength push.
    try:
        import imu
        ax, ay, _ = imu.acc_read()
    except Exception:
        ax, ay = 0.0, 0.0
    return (max(-1.0, min(1.0, ax / 6.0)),
            max(-1.0, min(1.0, ay / 6.0)))


class Starfield(app.App):
    """Fly a field of [x, y, depth] stars and steer it by tilting."""

    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False        # Have we taken the screen yet?
        self.warp = WARP       # Flight speed; UP/DOWN adjust it while running.
        self.tiltx = 0.0       # smoothed lean, -1..1
        self.tilty = 0.0
        # Scatter the stars, each already partway through its journey.
        self.stars = [[random.uniform(-SPREAD, SPREAD),
                       random.uniform(-SPREAD, SPREAD),
                       random.uniform(0.05, 1.0)] for _ in range(STARS)]

    # Keep the feel of the current lean, but let an edited WARP take effect.
    __live_state__ = ("tiltx", "tilty")

    def update(self, delta):
        if not self.fg:
            eventbus.emit(RequestForegroundPushEvent(self))
            eventbus.emit(PatternDisable())   # This sample drives the LED ring itself.
            self.fg = True
        dt = delta / 1000.0
        b = self.button_states
        if b.get(BUTTON_TYPES["CANCEL"]):
            b.clear()
            eventbus.emit(PatternEnable())    # Hand the ring back to the system.
            self.minimise()
            return False
        if b.get(BUTTON_TYPES["UP"]):
            b.clear()
            self.warp = min(2.0, self.warp * 1.4)
        if b.get(BUTTON_TYPES["DOWN"]):
            b.clear()
            self.warp = max(0.15, self.warp / 1.4)
        self.steer()
        self.fly(dt)
        self.light_leds()
        return True

    def steer(self):
        # Ease towards each tilt reading instead of snapping to it, so steering
        # feels like banking a spaceship rather than flicking a switch.
        tx, ty = read_tilt()
        self.tiltx += (tx - self.tiltx) * SMOOTH
        self.tilty += (ty - self.tilty) * SMOOTH

    def fly(self, dt):
        for star in self.stars:
            rush = 1.0 + ACCEL * (1.0 - star[2])
            star[2] -= self.warp * dt * rush        # Rush towards the camera.
            star[0] += self.tiltx * dt * TILT_GAIN  # The lean drags the field.
            star[1] += self.tilty * dt * TILT_GAIN
            # Past the camera or far off to one side? Send it to the back.
            if star[2] <= 0.05 or abs(star[0]) > 2 or abs(star[1]) > 2:
                star[0] = random.uniform(-SPREAD, SPREAD)
                star[1] = random.uniform(-SPREAD, SPREAD)
                star[2] = 1.0                       # Back on the far plane.

    def light_leds(self):
        # Point the ring into the lean: one bright LED at its angle, with a dim
        # neighbour on either side.
        for i in range(1, 13):
            tildagonos.leds[i] = (0, 0, 0)
        lean = (self.tiltx ** 2 + self.tilty ** 2) ** 0.5
        if lean > 0.08:                             # Ignore tiny wobbles.
            angle = math.atan2(self.tilty, self.tiltx)
            idx = int(round((angle + math.pi / 2) / 6.28318 * 12)) % 12
            glow = int(min(1.0, lean) * 255)
            dim = glow // 3
            tildagonos.leds[idx + 1] = (glow, glow, glow)
            tildagonos.leds[(idx + 1) % 12 + 1] = (dim, dim, dim)
            tildagonos.leds[(idx + 11) % 12 + 1] = (dim, dim, dim)
        tildagonos.leds.write()

    def draw(self, ctx):
        ctx.save()
        ctx.rgb(0, 0, 0).rectangle(-120, -120, 240, 240).fill()
        for star in self.stars:
            z = star[2]
            # The header's perspective rule: divide the sideways offsets by
            # distance. FOV is the zoom -- pixels per unit of offset at z = 1.
            px = star[0] / z * FOV
            py = star[1] / z * FOV
            if px * px + py * py > 118.0 * 118.0:   # Outside the round glass.
                continue
            bright = 1.0 - z            # Nearer means brighter.
            if bright < 0.05:           # Newborn stars are still too dim to see.
                continue
            ctx.rgba(bright * STAR[0], bright * STAR[1],
                     min(1.0, bright + BLUE_TINT) * STAR[2], 1.0)
            ctx.arc(px, py, STAR_CORE + bright * GROW, 0, 6.2832, True).fill()
        ctx.restore()


__app_export__ = Starfield

# ------------------------------ try this --------------------------------------
# - Pull FOV down to 40.0 and the field gathers into a snow globe. Push it past
#   150.0 and you are staring into a warp tunnel.
# - Set SMOOTH to 0.02 and tilt. The steering keeps gliding after you level out,
#   like a heavy ship taking its time to answer the helm.
# - Raise ACCEL to 2.0. Stars gather speed as they approach, turning a steady
#   cruise into a proper hyperspace jump.
