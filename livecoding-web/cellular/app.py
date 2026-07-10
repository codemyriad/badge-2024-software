# cellular (12) -- Cellular playground. Three tiny rules turn random noise into
# Life, Brian's Brain, or a cyclic chase of colour.
#
# HOW IT WORKS
#   The grid is a tiny world. A few times a second, every cell checks its eight
#   neighbours and the current rule chooses what happens next. LIFE_BIRTH and
#   LIFE_SURVIVAL hold Life's recipe; older survivors slowly blush red. In
#   BRAIN, sparks fade into resting cells, and BRAIN_BIRTH decides when a resting
#   cell ignites. In CYCLIC, the colours chase one another around a loop. Nothing
#   directs them, yet intricate patterns organise themselves.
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
LIFE_BIRTH = (3,)  # live-neighbour counts that create a cell; try (3, 6) 0<n<8
LIFE_SURVIVAL = (2, 3)  # counts that keep a cell alive; try (1, 2, 3) 0<a<8 0<b<8
BRAIN_BIRTH = 2    # nearby sparks needed to ignite a resting cell 0<n<8
CYCLE_DIAGONALS = False  # True lets the colour chase cross corners
LIFE_YOUNG = (0.2, 1.0, 0.3)   # Life cell, freshly born (green)
LIFE_OLD   = (1.0, 0.4, 0.3)   # Life cell, old survivor (red blush)
FIRING     = (0.4, 0.8, 1.0)   # Brian's Brain spark colour (electric blue)
TIRED      = (0.1, 0.2, 0.4)   # Brian's Brain tired colour (dim)
CYCLE_COLOURS = ((1.0, 0.3, 0.2), (0.9, 0.8, 0.2),  # cyclic tribes:
                 (0.2, 0.8, 0.5), (0.3, 0.4, 1.0))  # red, yellow, green, blue

OFF = -(GRID - 1) * CELL / 2.0     # leftmost column, so the grid sits centred

# ------------------------------ the rules ------------------------------------
# A rule answers one question for one cell: "Given my state s and my eight
# neighbours, what will I be next?" step() asks every cell once per generation.

def life(s, nbrs):
    # Conway's Game of Life: the two neighbour-count recipes are above.
    n = sum(nbrs)
    return 1 if n in LIFE_BIRTH or (s and n in LIFE_SURVIVAL) else 0

def brain(s, nbrs):
    # Brian's Brain: a firing cell (1) tires (2), then rests (0). BRAIN_BIRTH is
    # the exact number of neighbouring sparks that wakes a resting cell.
    if s:
        return (s + 1) % 3
    return 1 if sum(1 for v in nbrs if v == 1) == BRAIN_BIRTH else 0

def cyclic(s, nbrs):
    # Each colour becomes the next when that colour touches it. Corners can count.
    eater = (s + 1) % len(CYCLE_COLOURS)
    touching = nbrs if CYCLE_DIAGONALS else (nbrs[1], nbrs[3], nbrs[4], nbrs[6])
    return eater if eater in touching else s

RULES = (life, brain, cyclic)
NAMES = ("life", "brain", "cyclic")


class Cellular(app.App):
    """Step the tiny world every few frames, then paint the result."""

    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False    # have we taken the screen yet?
        self.rule = 0      # which rule is live
        self.frame = 0     # frames seen -- a generation every STEP_EVERY
        self.reseed()

    # Preserve the chosen rule and timing, then rebuild its grid after an edit.
    __live_state__ = ("fg", "rule", "frame")

    def reseed(self):
        # Cyclic needs all four states; Life and Brain begin with a binary soup.
        if self.rule % len(RULES) == 2:
            self.cur = [[random.randrange(len(CYCLE_COLOURS)) for _ in range(GRID)]
                        for _ in range(GRID)]
        else:
            self.cur = [[1 if random.random() < SEED else 0
                         for _ in range(GRID)] for _ in range(GRID)]
        self.age = [[0] * GRID for _ in range(GRID)]
        self.seed_shape = (self.rule % len(RULES), GRID, len(CYCLE_COLOURS))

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
        # Live migration restores rule after __init__; make its new seed agree.
        if self.seed_shape != (self.rule % len(RULES), GRID, len(CYCLE_COLOURS)):
            self.reseed()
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
                    c = CYCLE_COLOURS[v % len(CYCLE_COLOURS)]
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
# - Set CYCLE_DIAGONALS to True. Corner contact will count too, weaving the
#   colour chase into tighter storms.
# - Set LIFE_BIRTH to (3, 6). This close cousin of HighLife grows lacy structures
#   that sometimes appear to copy themselves.
# - Set BRAIN_BIRTH to 1: every lone spark blooms into a ring.
