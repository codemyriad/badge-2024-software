# tunnel (5) -- Polar tunnel. A stack of concentric rings breathes and drifts
# until those flat circles become a 3D tunnel rushing past you.
#
# HOW IT WORKS
#   Every frame, each ring asks one question: "How bright am I right now?"
#   A sine wave supplies the answer as it travels outwards through the stack.
#   CONTRAST shapes the resulting bright band; LINE_GLOW makes its rings swell.
#   The band rolls towards you and creates the sense of forward motion. Meanwhile,
#   WANDER_X and WANDER_Y steer the mouth around a looping path. Small, distant
#   rings take the full drift while large, nearby rings barely move. Your brain
#   sees a tunnel.
#
# See also:  near and far things shifting by different amounts is the depth
#            cue this code fakes -- https://en.wikipedia.org/wiki/Parallax
#
# BUTTONS   LEFT/RIGHT previous/next colour scheme - CANCEL exits
import app
import math
from events.input import Buttons, BUTTON_TYPES
from system.eventbus import eventbus
from system.scheduler.events import RequestForegroundPushEvent

# ------------------------------ tweak me -------------------------------------
# Drag a number to change it. Double-click it (or tap it on a phone) for a slider.
# A "MIN<n<MAX" note sets the slider's range.
RINGS     = 22     # rings in the stack; 10 is sparse, 34 is dense 6<n<40
INNER     = 6.0    # smallest-ring radius; bigger opens the tunnel mouth 2<n<24
RING_GAP  = 5.2    # px from one ring to the next 2<n<10
BREATH    = 3.0    # bright-band speed; negative rolls inward -6<n<8
RIPPLE    = 0.55   # wave crowding; bigger squeezes more bands in 0<n<2
WANDER    = 12.0   # mouth drift; 30 gets seasick 0<n<40
WANDER_X  = 0.7    # horizontal drift rhythm 0<n<2
WANDER_Y  = 0.9    # vertical rhythm; match WANDER_X for a clean circle 0<n<2
CONTRAST  = 2.0    # bright-band shape; 1.0 is soft, 4.0 is sharp 0.5<n<5
LINE_MIN  = 2.0    # width of the darkest rings in px 0<n<8
LINE_GLOW = 4.0    # extra width added at a wave crest in px 0<n<10

# --------------------------- pick the colours --------------------------------
# Click a scheme to switch it live; on a real badge, LEFT/RIGHT cycle through
# them. A tint controls how much of each colour channel a ring keeps. Each value
# is between 0 and 1, so its swatch opens a colour picker. BOOST lets a channel
# reach full brightness before the wave peaks -- the secret behind fire's glow.
TINT = (0.8, 0.85, 1.0)     #: moonlight
# TINT = (1.0, 0.45, 0.1)   #: fire
# TINT = (0.2, 0.7, 1.0)    #: ice
# TINT = (1.0, 0.25, 1.0)   #: magenta
BOOST = 1.35      # colour punch; 1.0 stays unsaturated, higher values flare 0<n<3

PALETTE = ((0.8, 0.85, 1.0), (1.0, 0.45, 0.1),
           (0.2, 0.7, 1.0), (1.0, 0.25, 1.0))   # what LEFT/RIGHT cycle

TAU = 6.28318


def tinted(glow, tint):
    # Multiply brightness by the scheme tint and BOOST, then cap it at full.
    g = glow * BOOST
    return (min(1.0, g * tint[0]),
            min(1.0, g * tint[1]),
            min(1.0, g * tint[2]))


class Tunnel(app.App):
    """Keep time, cycle colour schemes, and draw the breathing ring stack."""

    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False        # Have we taken the screen yet?
        self.t = 0.0           # seconds since start
        self.tint = TINT       # The live tint selected above.

    # Carry time across live edits, but not the tint, so a click swaps schemes.
    __live_state__ = ("t",)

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
        if b.get(BUTTON_TYPES["RIGHT"]) or b.get(BUTTON_TYPES["LEFT"]):
            step = 1 if b.get(BUTTON_TYPES["RIGHT"]) else -1
            b.clear()
            here = PALETTE.index(self.tint) if self.tint in PALETTE else 0
            self.tint = PALETTE[(here + step) % len(PALETTE)]
        return True

    def draw(self, ctx):
        ctx.save()
        ctx.rgb(0, 0, 0).rectangle(-120, -120, 240, 240).fill()
        t = self.t
        # Two waves at slightly different speeds send the tunnel mouth around a
        # slow loop whose path never quite repeats.
        ox = math.sin(t * WANDER_X) * WANDER
        oy = math.cos(t * WANDER_Y) * WANDER
        tint = self.tint
        for k in range(RINGS):
            # Find this ring's place on the wave rolling through the stack.
            glow = 0.5 + 0.5 * math.sin(k * RIPPLE - t * BREATH)
            glow = glow ** CONTRAST       # Higher contrast deepens the shadows.
            cr, cg, cb = tinted(glow, tint)
            ctx.line_width = LINE_MIN + glow * LINE_GLOW
            # For parallax, far (small) rings take the full wobble while nearby
            # rings take almost none. k/RINGS tells us how near each ring is.
            depth = k / RINGS
            ctx.rgba(cr, cg, cb, 0.5 + 0.5 * glow)  # Dim rings become translucent.
            ctx.arc(ox * (1 - depth), oy * (1 - depth),
                    INNER + k * RING_GAP, 0, TAU, True).stroke()
        ctx.restore()


__app_export__ = Tunnel

# ------------------------------ try this --------------------------------------
# - Set WANDER to 0.0 to stop the drift and leave a perfect set of breathing rings.
# - Make BREATH negative (-3.0). The wave turns inwards and the tunnel swallows
#   you instead of spitting you out.
# - Lower CONTRAST to 1.0 for a soft rolling glow, or raise it to 4.0 for a thin
#   pulse of light. LINE_GLOW decides how dramatically that pulse swells.
