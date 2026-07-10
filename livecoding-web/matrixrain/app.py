# matrixrain (8) -- Digital rain. Luminous glyphs stream down the round display,
# each column trailing a bright head and a fading tail.
#
# HOW IT WORKS
#   Each column is a falling ribbon of letters with its own speed and tail
#   length. On every frame, it moves by speed × that frame's duration, flickers
#   an occasional letter, and checks whether its tail has left the bottom. When
#   the whole tail is gone, the ribbon returns above the top with a fresh speed
#   and length. Glyphs beyond the round glass are simply left undrawn.
#
# See also:  Matrix digital rain -- https://en.wikipedia.org/wiki/Matrix_digital_rain
#
# BUTTONS   LEFT/RIGHT previous/next colour - CANCEL exits
import app
import random
from events.input import Buttons, BUTTON_TYPES
from system.eventbus import eventbus
from system.scheduler.events import RequestForegroundPushEvent

# ------------------------------ tweak me -------------------------------------
# Drag a number to change it. Double-click it (or tap it on a phone) for a slider.
# A "MIN<n<MAX" note sets the slider's range.
COLS     = 15     # rain columns; try 8 (sparse) or 22 (dense) 0<n<32
CELL     = 15     # glyph size and row spacing in px; try a chunky 24 4<n<40
FALL_MIN = 45.0   # slowest column in px/sec 0<n<200
FALL_MAX = 130.0  # fastest column in px/sec; try a stormy 300.0 0<n<400
TAIL_MIN = 6      # shortest tail in glyphs 0<n<40
TAIL_MAX = 16     # longest tail in glyphs; try long streamers at 24 0<n<40
FLICKER  = 0.15   # chance per frame of a letter swap; 0.9 boils 0<n<1
TINTS = ((0.3, 1.0, 0.4),   # phosphor green   <- cycle these with LEFT/RIGHT
         (1.0, 0.7, 0.1),   # amber terminal
         (0.3, 0.9, 1.0),   # ice cyan
         (0.8, 0.4, 1.0))   # violet
HEAD_TINT = (0.9, 1.0, 0.9) # colour of each bright leading glyph
TAIL_GLOW = 0.25             # faintest tail opacity; 0 vanishes into black 0<n<1

GLYPHS = "0123456789ABCDFHKMNPXYZ#*<>/"   # the alphabet the rain is made of
R2 = 116 * 116            # The glass is round: skip glyphs past radius 116.


def new_column(x, head_y):
    # Make one ribbon: its position, falling speed, length, and letters.
    shortest = min(TAIL_MIN, TAIL_MAX)
    longest = max(TAIL_MIN, TAIL_MAX)
    tail = max(1, random.randint(shortest, longest))
    return {"x": x,
            "y": head_y,
            "speed": random.uniform(FALL_MIN, FALL_MAX),
            "tail": tail,
            "glyphs": [random.choice(GLYPHS) for _ in range(tail)]}


class Matrixrain(app.App):
    """Lower every column, flicker an occasional letter, and redraw the rain."""

    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False     # Have we taken the screen yet?
        self.tint = 0       # Which colour is live.
        # Place one column in each slot across the screen, already mid-fall.
        span = (COLS - 1) * CELL
        self.cols = [new_column(-span / 2.0 + c * CELL,
                                random.uniform(-140, 40))
                     for c in range(COLS)]

    def update(self, delta):
        if not self.fg:
            eventbus.emit(RequestForegroundPushEvent(self))
            self.fg = True
        dt = delta / 1000.0
        b = self.button_states
        if b.get(BUTTON_TYPES["CANCEL"]):
            b.clear()
            self.minimise()
            return False
        if b.get(BUTTON_TYPES["RIGHT"]) or b.get(BUTTON_TYPES["LEFT"]):
            step = 1 if b.get(BUTTON_TYPES["RIGHT"]) else -1
            b.clear()
            self.tint = (self.tint + step) % len(TINTS)
        for col in self.cols:
            col["y"] += col["speed"] * dt
            if random.random() < FLICKER:            # Swap one letter, anywhere.
                glyph = random.randint(0, len(col["glyphs"]) - 1)
                col["glyphs"][glyph] = random.choice(GLYPHS)
            if col["y"] - col["tail"] * CELL > 128:  # The whole tail is off-screen.
                col.update(new_column(col["x"], -140))
        return True

    def draw(self, ctx):
        ctx.save()
        ctx.rgb(0, 0, 0).rectangle(-120, -120, 240, 240).fill()
        ctx.font_size = CELL
        ctx.text_align = ctx.LEFT
        tint = TINTS[self.tint % len(TINTS)]
        for col in self.cols:
            x = col["x"]
            head = col["y"]
            for k in range(col["tail"]):
                gy = head - k * CELL                 # k glyphs behind the head.
                if gy < -120 or gy > 120:
                    continue
                if x * x + gy * gy > R2:             # off the round glass
                    continue
                if k == 0:
                    ctx.rgb(*HEAD_TINT)
                else:
                    fade = 1.0 - k / col["tail"]     # 1 at the head, 0 at the tip.
                    ctx.rgba(tint[0] * fade, tint[1] * fade, tint[2] * fade,
                             TAIL_GLOW + (1.0 - TAIL_GLOW) * fade)
                ctx.move_to(x, gy).text(col["glyphs"][k])
        ctx.restore()


__app_export__ = Matrixrain

# ------------------------------ try this --------------------------------------
# - Set GLYPHS = "01" for binary rain, or hide a message in it: "EMF2026 ".
# - Raise FLICKER to 0.9 and the letters boil; at 0.0, each column's text freezes.
# - Set HEAD_TINT to (1.0, 0.3, 0.1) and TAIL_GLOW to 0.05. Ember-red heads
#   streak out of tails that disappear into the black.
