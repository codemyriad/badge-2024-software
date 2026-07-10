# cellular (12) -- Cellular playground. Three tiny rules turn random noise into
# Life, Brian's Brain, or a cyclic chase of colour.
#
# HOW IT WORKS
#   The grid is a tiny world. A few times a second, every cell checks its eight
#   neighbours and the current rule chooses what happens next. In LIFE, a cell
#   is born beside exactly 3 live neighbours and survives with 2 or 3; older
#   survivors slowly blush red. In BRAIN, sparks fade into resting cells, and
#   resting cells ignite beside exactly 2 sparks. In CYCLIC, four colours chase
#   one another around a loop. Nothing directs them, yet intricate patterns
#   organise themselves.
#
# See also:  Conway's Game of Life -- https://en.wikipedia.org/wiki/Conway%27s_Game_of_Life
#            Brian's Brain -- https://en.wikipedia.org/wiki/Brian%27s_Brain
#            cyclic CA -- https://en.wikipedia.org/wiki/Cyclic_cellular_automaton
#
# BUTTONS   LEFT/RIGHT previous/next rule - CONFIRM reseeds - CANCEL exits
import app
import random
from events.input import Buttons, BUTTON_TYPES
from system.eventbus import eventbus
from system.scheduler.events import RequestForegroundPushEvent

# ------------------------------ tweak me -------------------------------------
# Drag a number to change it. Double-click it (or tap it on a phone) for a slider.
# A "MIN<n<MAX" note sets the slider's range.
GRID       = 20    # cells per side; try 14, above 20 works the badge hard 4<n<28
CELL       = 10    # cell size in px; try 11 to fill the screen 4<n<20
STEP_EVERY = 3     # frames per generation; 1 races, 8 crawls 0<n<16
SEED       = 0.32  # fraction alive on reseed; 0.1 lonely, 0.6 mobbed 0<n<1
GAP        = 0.6   # grout between cells; 0.0 fuses, 3.0 makes beads 0<n<5
AGE_TINT   = 0.1   # how fast Life survivors blush red; try 0.5 0<n<1
LIFE_YOUNG = (0.2, 1.0, 0.3)   # Life cell, freshly born (green)
LIFE_OLD   = (1.0, 0.4, 0.3)   # Life cell, old survivor (red blush)
FIRING     = (0.4, 0.8, 1.0)   # Brian's Brain spark colour (electric blue)
TIRED      = (0.1, 0.2, 0.4)   # Brian's Brain tired colour (dim)

OFF = -(GRID - 1) * CELL / 2.0     # leftmost column, so the grid sits centred

# ------------------------------ the rules ------------------------------------
# A rule answers one question for one cell: "Given my state s and my eight
# neighbours, what will I be next?" step() asks every cell once per generation.

def life(s, nbrs):
    # Conway's Game of Life: birth beside exactly 3; survival beside 2 or 3
    n = sum(nbrs)
    return 1 if n == 3 or (s and n == 2) else 0

def brain(s, nbrs):
    # Brian's Brain: a firing cell (1) tires (2), then rests (0). A resting
    # cell beside exactly 2 sparks ignites, sending waves across the grid.
    if s:
        return (s + 1) % 3
    return 1 if sum(1 for v in nbrs if v == 1) == 2 else 0

def cyclic(s, nbrs):
    # Four colours chase in a circle: s becomes colour s+1 when that colour
    # touches it above, below, left, or right (nbrs 1, 3, 4, and 6).
    eater = (s + 1) % 4
    return eater if eater in (nbrs[1], nbrs[3], nbrs[4], nbrs[6]) else s

RULES = (life, brain, cyclic)
NAMES = ("life", "brain", "cyclic")
CYCLE_COLOURS = ((1.0, 0.3, 0.2), (0.9, 0.8, 0.2),    # cyclic's four tribes:
                 (0.2, 0.8, 0.5), (0.3, 0.4, 1.0))    # red yellow green blue


class Cellular(app.App):
    """Step the tiny world every few frames, then paint the result."""

    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False    # have we taken the screen yet?
        self.rule = 0      # which rule is live
        self.frame = 0     # frames seen -- a generation every STEP_EVERY
        self.reseed()

    def reseed(self):
        # Cyclic needs all four states; Life and Brain begin with a binary soup.
        if self.rule % len(RULES) == 2:
            self.cur = [[random.randrange(4) for _ in range(GRID)]
                        for _ in range(GRID)]
        else:
            self.cur = [[1 if random.random() < SEED else 0
                         for _ in range(GRID)] for _ in range(GRID)]
        self.age = [[0] * GRID for _ in range(GRID)]

    def step(self, rule):
        # % GRID wraps the edges: a glider leaving the right re-enters left.
        g = self.cur
        nxt = [[0] * GRID for _ in range(GRID)]
        for y in range(GRID):
            ym, yp = (y - 1) % GRID, (y + 1) % GRID
            for x in range(GRID):
                xm, xp = (x - 1) % GRID, (x + 1) % GRID
                v = rule(g[y][x], (g[ym][xm], g[ym][x], g[ym][xp], g[y][xm],
                                   g[y][xp], g[yp][xm], g[yp][x], g[yp][xp]))
                nxt[y][x] = v
                self.age[y][x] = self.age[y][x] + 1 if v else 0
        self.cur = nxt

    def update(self, delta):
        if not self.fg:
            eventbus.emit(RequestForegroundPushEvent(self))
            self.fg = True
        b = self.button_states
        if b.get(BUTTON_TYPES["CANCEL"]):
            b.clear()
            self.minimise()
            return False
        if b.get(BUTTON_TYPES["CONFIRM"]):
            b.clear()
            self.reseed()
        if b.get(BUTTON_TYPES["RIGHT"]) or b.get(BUTTON_TYPES["LEFT"]):
            step = 1 if b.get(BUTTON_TYPES["RIGHT"]) else -1
            b.clear()
            self.rule = (self.rule + step) % len(RULES)
            self.reseed()
        self.frame += 1
        if self.frame % max(1, STEP_EVERY) == 0:   # max() survives a drag to 0
            self.step(RULES[self.rule % len(RULES)])
        return True

    def draw(self, ctx):
        ctx.save()
        ctx.rgb(0, 0, 0).rectangle(-120, -120, 240, 240).fill()
        rule = self.rule % len(RULES)
        for y in range(GRID):
            top = OFF + y * CELL - CELL / 2
            for x in range(GRID):
                v = self.cur[y][x]
                if v == 0 and rule != 2:
                    continue          # State 0 stays black in Life and Brain.
                if rule == 0:
                    blush = min(1.0, self.age[y][x] * AGE_TINT)
                    ctx.rgb(LIFE_YOUNG[0] + (LIFE_OLD[0] - LIFE_YOUNG[0]) * blush,
                            LIFE_YOUNG[1] + (LIFE_OLD[1] - LIFE_YOUNG[1]) * blush,
                            LIFE_YOUNG[2] + (LIFE_OLD[2] - LIFE_YOUNG[2]) * blush)
                elif rule == 1:
                    c = FIRING if v == 1 else TIRED   # Tired cells are dim.
                    ctx.rgb(c[0], c[1], c[2])
                else:
                    c = CYCLE_COLOURS[v % 4]
                    ctx.rgb(c[0], c[1], c[2])
                ctx.rectangle(OFF + x * CELL - CELL / 2, top,
                              CELL - GAP, CELL - GAP).fill()
        ctx.rgb(0.6, 0.6, 0.6)
        ctx.font_size = 14
        ctx.text_align = ctx.CENTER
        ctx.move_to(0, 112).text(NAMES[rule])
        ctx.restore()


__app_export__ = Cellular

# ------------------------------ try this --------------------------------------
# - In cyclic(), replace the four-neighbour tuple with `nbrs`. Diagonal contact
#   will count too, weaving the colour chase into tighter storms.
# - In life(), change `n == 3` to `n in (3, 6)`. This close cousin of HighLife
#   grows lacy structures that sometimes appear to copy themselves.
# - In brain(), change `== 2` to `== 1`: every lone spark blooms into a ring.
