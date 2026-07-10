# metaballs (14) -- Orbiting metaballs. Glowing blobs circle the centre and
# seem to melt into one another whenever their halos overlap.
#
# HOW IT WORKS
#   True metaballs calculate a "goo field" at every pixel -- too much work for
#   this animation. Here, each blob is a stack of translucent discs: small and
#   bright at the core, broad and faint at the edge. Colour builds up wherever
#   those discs overlap. When two blobs draw close, their halos form a bright
#   bridge and your eye completes the illusion of liquid merging. AXIS_PACE
#   shapes every orbit; SCATTER gives each blob a slightly different rhythm, so
#   they keep drifting apart and meeting again.
#
# Credits:   Jim Blinn invented metaballs for Carl Sagan's Cosmos --
#            https://en.wikipedia.org/wiki/Metaballs
#
# BUTTONS   LEFT/RIGHT previous/next blob count (3-5) - CANCEL exits
import app
import math
from events.input import Buttons, BUTTON_TYPES
from system.eventbus import eventbus
from system.scheduler.events import RequestForegroundPushEvent

TAU = 6.28318

# ------------------------------ tweak me -------------------------------------
# Drag a number to change it. Double-click it (or tap it on a phone) for a slider.
# A "MIN<n<MAX" note sets the slider's range.
SPEED   = 1.0    # pace of the dance; try 0.3 for lava-lamp drift or 2.5 for a rush 0<n<5
ORBIT   = 40     # average orbit radius in px; try 70 to hug the rim 0<n<120
SWAY    = 18     # orbit breathing distance; try 60 for wild dives 0<n<80
SIZE    = 46     # blob radius in px; try 65 for one large glob 0<n<100
LAYERS  = 5      # discs per blob; try 2 for flat discs or 8 for silky light 1<n<12
HAZE    = 0.12   # base halo alpha; try 0.30 for a foggy glow 0<n<1
GLOW    = 0.26   # extra core alpha; try 0.45 for hot centres 0<n<1
AXIS_PACE = (0.6, 0.5)  # horizontal and vertical tempo 0<a<2 0<b<2
SCATTER = (0.12, 0.10)  # extra tempo per blob; (0, 0) flies in formation 0<a<1 0<b<1
Y_SCALE = 0.9    # orbit height-to-width ratio; 0.3 skims the horizon 0<n<2
PALETTE = ((1.0, 0.3, 0.3), (0.3, 0.6, 1.0), (0.4, 1.0, 0.5),
           (1.0, 0.8, 0.2), (0.9, 0.4, 1.0))   # one colour per blob

# ------------------------------ one blob --------------------------------------

def draw_blob(ctx, x, y, colour):
    # Paint from the core out: each disc grows larger and fainter, giving the
    # blob a soft fade instead of a hard edge.
    for layer in range(LAYERS):
        heat = (LAYERS - layer) / LAYERS       # 1.0 at the core, ~0 outside
        radius = SIZE * (0.25 + 0.75 * (layer + 1) / LAYERS)
        ctx.rgba(colour[0], colour[1], colour[2], HAZE + GLOW * heat)
        ctx.arc(x, y, radius, 0, TAU, True).fill()


class Metaballs(app.App):
    """Guide each blob around a wobbly orbit and paint its layered glow."""

    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False        # Have we taken the screen yet?
        self.t = 0.0           # Seconds since launch, scaled by SPEED.
        self.count = 3         # Blobs on screen; RIGHT/LEFT cycle through 3-5.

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
        if b.get(BUTTON_TYPES["RIGHT"]):
            b.clear()
            self.count = 3 + (self.count - 2) % 3    # 3 -> 4 -> 5 -> 3
        if b.get(BUTTON_TYPES["LEFT"]):
            b.clear()
            self.count = 3 + (self.count - 1) % 3    # 3 -> 5 -> 4 -> 3
        return True

    def draw(self, ctx):
        ctx.save()
        ctx.rgb(0, 0, 0).rectangle(-120, -120, 240, 240).fill()
        t = self.t
        for k in range(self.count):
            # Start with the blobs evenly spaced around the circle...
            start = k * (TAU / self.count)
            # ...then let every orbit breathe in and out on its own rhythm.
            orbit = ORBIT + SWAY * math.sin(t * 0.5 + k)
            # SCATTER adds a little more tempo for each successive blob.
            x = math.cos(t * (AXIS_PACE[0] + SCATTER[0] * k) + start) * orbit
            y = (math.sin(t * (AXIS_PACE[1] + SCATTER[1] * k) + start)
                 * orbit * Y_SCALE)
            draw_blob(ctx, x, y, PALETTE[k % len(PALETTE)])
        ctx.restore()


__app_export__ = Metaballs

# ------------------------------ try this --------------------------------------
# - Set LAYERS to 1 and the liquid becomes a handful of flat circles. The whole
#   illusion lives in those layers of fading light.
# - Set SCATTER to (0.0, 0.0) for stately formation flying, then raise its two
#   numbers and watch the dancers peel away from one another.
# - Lower Y_SCALE to 0.3. The dance flattens into a shallow band, like glowing
#   creatures gathered on the horizon.
