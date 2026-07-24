# pipes (11) -- Growing pipes. A bright head wanders across a hidden grid,
# laying colourful pipe behind it like the classic screensaver.
#
# HOW IT WORKS
#   Beneath the screen is a grid of small cells. At each step, the pipe's head
#   finds its empty neighbours and chooses one, with a fondness for carrying
#   straight on. That preference creates the long, satisfying runs. When a
#   pipe boxes itself in, another begins on an empty cell in the next colour.
#   The ring of 12 LEDs is a gauge of how crowded the board is: the moment it
#   fills all the way round, the ring flares white, the board wipes clean and
#   the plumbing starts afresh.
#
# See also:  the Windows NT "3D Pipes" screensaver --
#            https://devblogs.microsoft.com/oldnewthing/20240611-00/?p=109881
#            the head walks a "self-avoiding walk", a real maths puzzle --
#            https://en.wikipedia.org/wiki/Self-avoiding_walk
#
# BUTTONS   LEFT/RIGHT previous/next palette - UP/DOWN faster/slower -
#           CONFIRM clears the board - CANCEL exits
import app
import random
from events.input import Buttons, BUTTON_TYPES
from system.eventbus import eventbus
from system.scheduler.events import RequestForegroundPushEvent
from system.patterndisplay.events import PatternDisable, PatternEnable
from tildagonos import tildagonos

# ------------------------------ tweak me -------------------------------------
# Drag a number to change it. Double-click it (or tap it on a phone) for a slider.
# A "MIN<n<MAX" note sets the slider's range.
GRID     = 24     # cells per side; try 12 with CELL 18 for chunky pipes 4<n<26
CELL     = 9      # grid spacing in px; try 18 with GRID 12 4<n<20
SPEED    = 2      # growth steps per frame; 0 pauses, 6 is time-lapse 0<n<12
STRAIGHT = 0.7    # straight-ahead preference; try 0.95 for long runs or 0.0 for no bias 0<n<1
FULL     = 0.72   # fill fraction before a wipe; try 0.98 for the last gaps 0<n<1
PIPE_W   = 5      # pipe width in px; every pipe already laid fattens live 0<n<20
HEAD_R   = 4      # glowing head radius in px; try 7 for a bright beacon 0<n<12
HEAD_COL = (1.0, 1.0, 1.0)   # wandering bead colour; try hot red (1.0, 0.1, 0.0)

# --------------------------- pick the palette ---------------------------------
# Three wardrobes for the same plumbing. Click a name and every pipe already
# on screen is redressed -- the board itself is carried across your edits, so
# only the colours change. Each (r, g, b) triple is a tappable swatch, and a
# palette can hold any number of them -- just keep at least one.
NEON    = ((0.2, 0.9, 1.0), (1.0, 0.5, 0.2), (0.5, 1.0, 0.4),
           (1.0, 0.3, 0.7), (0.8, 0.8, 0.3), (0.6, 0.5, 1.0))
CLASSIC = ((0.85, 0.55, 0.25), (0.75, 0.78, 0.82), (1.0, 0.8, 0.35),
           (0.45, 0.75, 0.55))            # copper, steel, brass, patina
MONO    = ((0.15, 0.65, 1.0),)            # a single cool blue for every pipe
PIPE_COLS = NEON        #: neon
# PIPE_COLS = CLASSIC   #: classic
# PIPE_COLS = MONO      #: mono

PALETTES = (NEON, CLASSIC, MONO)   # what LEFT/RIGHT cycle on a badge

DIRS = ((1, 0), (-1, 0), (0, 1), (0, -1))    # Right, left, down, up.


def cell_centre(cell):
    # Turn grid coordinates into screen pixels, keeping the grid centred.
    off = -(GRID - 1) * CELL / 2.0
    return (off + cell[0] * CELL, off + cell[1] * CELL)


class Pipes(app.App):
    """Grow colourful pipes cell by cell and illuminate the wandering head."""

    def __init__(self, config=None):
        super().__init__()
        self.button_states = Buttons(self)
        self.fg = False            # Have we taken the screen and LEDs yet?
        self.pal = PIPE_COLS       # The palette picked above; LEFT/RIGHT cycle it.
        self.speed = SPEED         # Steps per frame; UP/DOWN adjust it live.
        self.geom = (GRID, CELL)   # The grid this board was built for.
        self.wipe_board()

    # Carry the whole board across live edits -- explicit names carry sets and
    # lists too, not just scalars -- so every drag acts on the picture you are
    # watching. The palette and speed stay out: an edit re-reads them from the
    # constants above, so clicking a palette name or dragging SPEED works.
    # flash rides along too, or every keystroke would set off the wipe bloom.
    __live_state__ = ("fg", "visited", "segs", "head", "dir", "col", "geom",
                      "flash")

    def wipe_board(self):
        # A wipe earns a small firework: light_ring() flares the bezel white
        # while flash counts down to zero.
        self.flash = 6
        self.visited = set()   # Cells already claimed by a pipe.
        self.segs = []         # Finished pieces: (x1, y1, x2, y2, colour).
        self.col = -1          # Start just before the first palette entry.
        self.start_pipe()

    def start_pipe(self):
        # Begin a fresh pipe on any empty cell, dressed in the next colour.
        # Scanning the whole board is fine here: a pipe dies only now and
        # then, so this never runs every frame.
        free = [(x, y) for x in range(GRID) for y in range(GRID)
                if (x, y) not in self.visited]
        if not free:
            self.wipe_board()
            return
        self.head = random.choice(free)
        self.dir = random.choice(DIRS)
        self.visited.add(self.head)
        self.col = (self.col + 1) % len(self.pal)

    def grow(self):
        # Take one step into an empty neighbour, favouring straight ahead.
        x, y = self.head
        opts = []
        for d in DIRS:
            nx, ny = x + d[0], y + d[1]
            if 0 <= nx < GRID and 0 <= ny < GRID and (nx, ny) not in self.visited:
                opts.append(d)
        if not opts:
            self.start_pipe()          # Boxed in: abandon this pipe and start afresh.
            return
        if self.dir in opts and random.random() < STRAIGHT:
            d = self.dir
        else:
            d = random.choice(opts)    # Turn a corner.
        nx, ny = x + d[0], y + d[1]
        self.segs.append(cell_centre((x, y)) + cell_centre((nx, ny)) + (self.col,))
        self.visited.add((nx, ny))
        self.head = (nx, ny)
        self.dir = d
        if len(self.visited) > GRID * GRID * FULL:
            self.wipe_board()          # The board is crowded; start over.

    def update(self, delta):
        if not self.fg:
            eventbus.emit(RequestForegroundPushEvent(self))
            eventbus.emit(PatternDisable())   # Borrow the LED ring for the gauge.
            self.fg = True
        if self.geom != (GRID, CELL):
            # The carried board was built for another grid; its pixels would
            # land in the wrong places, so start a fresh board at the new size.
            self.geom = (GRID, CELL)
            self.wipe_board()
        self.col %= len(self.pal)   # A palette click can have fewer colours.
        b = self.button_states
        if b.get(BUTTON_TYPES["CANCEL"]):
            b.clear()
            eventbus.emit(PatternEnable())    # Give the LED ring back.
            self.minimise()
            return False
        if b.get(BUTTON_TYPES["CONFIRM"]):
            b.clear()
            self.wipe_board()
        if b.get(BUTTON_TYPES["RIGHT"]) or b.get(BUTTON_TYPES["LEFT"]):
            step = 1 if b.get(BUTTON_TYPES["RIGHT"]) else -1
            b.clear()
            here = PALETTES.index(self.pal) if self.pal in PALETTES else 0
            self.pal = PALETTES[(here + step) % len(PALETTES)]
        if b.get(BUTTON_TYPES["UP"]):
            b.clear()
            self.speed = min(12, self.speed + 1)
        if b.get(BUTTON_TYPES["DOWN"]):
            b.clear()
            self.speed = max(0, self.speed - 1)   # 0 pauses the plumbing.
        for _ in range(self.speed):
            self.grow()
        self.light_ring()
        return True

    def light_ring(self):
        if self.flash:
            # The wipe bloom: every LED flares white and fades over six frames.
            self.flash -= 1
            v = int(255 * self.flash / 6)
            for i in range(1, 13):
                tildagonos.leds[i] = (v, v, v)
            tildagonos.leds.write()
            return
        # The bezel is a progress bar for the wipe: LEDs fill clockwise from
        # the top as pipes claim the board, in the colour of the live pipe.
        cap = max(1.0, GRID * GRID * FULL)   # Stay safe if FULL is dragged to 0.
        lit = int(min(1.0, len(self.visited) / cap) * 12 + 0.5)
        r, g, bl = self.pal[self.col % len(self.pal)]
        for i in range(1, 13):
            if i <= lit:
                tildagonos.leds[i] = (int(r * 255), int(g * 255), int(bl * 255))
            else:
                tildagonos.leds[i] = (0, 0, 0)
        tildagonos.leds.write()

    def draw(self, ctx):
        ctx.save()
        ctx.rgb(0, 0, 0).rectangle(-120, -120, 240, 240).fill()
        ctx.line_width = PIPE_W
        # A pipe lays its segments in one unbroken run, so colours arrive in
        # runs too. One pass batches each run into a single path and strokes
        # only when the colour changes -- a full board has roughly 400
        # segments, and stroking each one separately stalls the real badge.
        pal = self.pal
        last = None
        for (x1, y1, x2, y2, c) in self.segs:
            ci = c % len(pal)         # Modulo keeps old pipes on a new palette.
            if ci != last:
                if last is not None:
                    ctx.stroke()
                ctx.rgb(*pal[ci])
                last = ci
            ctx.move_to(x1, y1).line_to(x2, y2)
        if last is not None:
            ctx.stroke()
        # A bright bead in HEAD_COL marks the head, so you can watch it think.
        hx, hy = cell_centre(self.head)
        ctx.rgb(*HEAD_COL)
        ctx.arc(hx, hy, HEAD_R, 0, 6.2832, True).fill()
        if self.speed == 0:
            # A frozen screen with no words looks broken; say what happened.
            ctx.rgb(0.7, 0.7, 0.7)
            ctx.font_size = 16
            ctx.text_align = ctx.CENTER
            ctx.move_to(0, 112).text("paused -- UP resumes")
        ctx.restore()


__app_export__ = Pipes

# ------------------------------ try this --------------------------------------
# - Lower STRAIGHT to 0.0 and the head rolls the dice at every cell, scribbling
#   wildly. At 0.95, it shoots down long runs and turns only when it must.
# - Click "#: mono", then tap its swatch and drag the picker around. Every pipe
#   already laid follows, live -- the board survives your edits, only the
#   paint changes.
# - The ring is a fuse: drag FULL down and the moment it dips below the lit
#   LEDs, the board detonates under your finger. Park FULL at 0.1, press UP a
#   few times, and the plumbing wipes every few seconds -- a heartbeat you
#   conduct.
# - Press DOWN until the speed hits zero. The head freezes mid-thought, and you
#   can study the exact cells it must choose between before pressing UP again.
