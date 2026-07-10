# pipes (11) -- Growing pipes. A bright head wanders across a hidden grid,
# laying colourful pipe behind it like the classic screensaver.
#
# HOW IT WORKS
#   Beneath the screen is a grid of small cells. At each step, the pipe's head
#   finds its empty neighbours and chooses one, with a fondness for carrying
#   straight on. That preference creates the long, satisfying runs. When a
#   pipe boxes itself in, another begins on an empty cell in the next colour.
#   Once the board is crowded, it wipes clean and the plumbing starts afresh.
#
# See also:  the Windows NT "3D Pipes" screensaver --
#            https://devblogs.microsoft.com/oldnewthing/20240611-00/?p=109881
#
# BUTTONS   CONFIRM clears the board - CANCEL exits
import app
import random
from events.input import Buttons, BUTTON_TYPES
from system.eventbus import eventbus
from system.scheduler.events import RequestForegroundPushEvent

# ------------------------------ tweak me -------------------------------------
# Drag a number to change it. Double-click it (or tap it on a phone) for a slider.
# A "MIN<n<MAX" note sets the slider's range.
GRID     = 24     # cells per side; try 12 with CELL 18 for chunky pipes 4<n<40
CELL     = 9      # grid spacing in px; try 18 with GRID 12 4<n<40
SPEED    = 2      # growth steps per frame; try 6 for time-lapse plumbing 0<n<12
STRAIGHT = 0.7    # straight-ahead preference; try 0.95 for long runs or 0.0 for no bias 0<n<1
FULL     = 0.72   # fill fraction before a wipe; try 0.98 for the last gaps 0<n<1
PIPE_W   = 5      # pipe width in px; try 11 with CELL 18 0<n<20
HEAD_R   = 4      # glowing head radius in px; try 7 for a bright beacon 0<n<12
PIPE_COLS = ((0.2, 0.9, 1.0), (1.0, 0.5, 0.2), (0.5, 1.0, 0.4),
             (1.0, 0.3, 0.7), (0.8, 0.8, 0.3), (0.6, 0.5, 1.0))
HEAD_COL = (1.0, 1.0, 1.0)   # wandering bead colour; try hot red (1.0, 0.1, 0.0)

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
        self.fg = False        # Have we taken the screen yet?
        self.wipe_board()

    def wipe_board(self):
        self.visited = set()   # Cells already claimed by a pipe.
        self.segs = []         # Finished pieces: (x1, y1, x2, y2, colour).
        self.col = -1          # Start just before the first palette entry.
        self.start_pipe()

    def start_pipe(self):
        # Begin a fresh pipe on any empty cell, dressed in the next colour.
        free = [(x, y) for x in range(GRID) for y in range(GRID)
                if (x, y) not in self.visited]
        if not free:
            self.wipe_board()
            return
        self.head = random.choice(free)
        self.dir = random.choice(DIRS)
        self.visited.add(self.head)
        self.col = (self.col + 1) % len(PIPE_COLS)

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
            self.fg = True
        # A live palette edit can shorten PIPE_COLS while preserving this index.
        self.col %= len(PIPE_COLS)
        b = self.button_states
        if b.get(BUTTON_TYPES["CANCEL"]):
            b.clear()
            self.minimise()
            return False
        if b.get(BUTTON_TYPES["CONFIRM"]):
            b.clear()
            self.wipe_board()
        for _ in range(SPEED):
            self.grow()
        return True

    def draw(self, ctx):
        ctx.save()
        ctx.rgb(0, 0, 0).rectangle(-120, -120, 240, 240).fill()
        ctx.line_width = PIPE_W
        # Batch every segment of one colour into a single path and stroke it
        # once (at most six stroke() calls per frame). A full board has roughly
        # 400 segments; stroking each one separately stalls the real badge.
        for ci in range(len(PIPE_COLS)):
            drew = False
            for (x1, y1, x2, y2, c) in self.segs:
                if c == ci:
                    ctx.move_to(x1, y1).line_to(x2, y2)
                    drew = True
            if drew:
                ctx.rgb(*PIPE_COLS[ci])
                ctx.stroke()
        # A bright bead in HEAD_COL marks the head, so you can watch it think.
        hx, hy = cell_centre(self.head)
        ctx.rgb(*HEAD_COL)
        ctx.arc(hx, hy, HEAD_R, 0, 6.2832, True).fill()
        ctx.restore()


__app_export__ = Pipes

# ------------------------------ try this --------------------------------------
# - Lower STRAIGHT to 0.0 and the head rolls the dice at every cell, scribbling
#   wildly. At 0.95, it shoots down long runs and turns only when it must.
# - Try GRID = 12, CELL = 18 and PIPE_W = 11 for chunky retro plumbing in the
#   same screen-sized footprint.
# - Replace PIPE_COLS with ((0.1, 0.8, 1.0),) and set HEAD_COL to
#   (1.0, 0.1, 0.0). One cool blue pipe grows behind a hot red welding spark.
