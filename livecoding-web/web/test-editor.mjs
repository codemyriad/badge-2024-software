import { EditorState } from "@codemirror/state";
import { python } from "@codemirror/lang-python";

import {
  badgeCompletions,
  isNumberAdjustable,
  learningStructure,
} from "./src/editor.js";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function completions(doc, explicit = false) {
  const state = EditorState.create({ doc, extensions: [python()] });
  return badgeCompletions({ state, pos: state.doc.length, explicit });
}

function option(doc, label, explicit = false) {
  const result = completions(doc, explicit);
  assert(result, `expected completions after ${JSON.stringify(doc)}`);
  const found = result.options.find((item) => item.label === label);
  assert(found, `expected ${label} after ${JSON.stringify(doc)}`);
  return found;
}

const arc = option("def draw(self, ctx):\n    ctx.ar", "arc");
assert(
  arc.apply === "arc(0, 0, 32, 0, 6.2832, True).fill()",
  "ctx.arc should insert a complete visible operation",
);

const sine = option("import math\nmath.si", "sin");
assert(sine.apply === "sin(0.0)", "math.sin should insert a complete call");

option("import math as m\nm.sq", "sqrt");
option("import random\nrandom.un", "uniform");
option("import imu\nimu.acc", "acc_read");
option("from system.eventbus import eventbus\neventbus.em", "emit");
option("from tildagonos import tildagonos\ntildagonos.leds.wr", "write");

option(
  "class Demo:\n    def __init__(self):\n        self.speed = 1.0\n\n    def go(self):\n        self.sp",
  "speed",
);
option(
  "class Demo:\n    def __init__(self):\n        self.points = []\n\n    def go(self):\n        self.points.ap",
  "append",
);
option(
  "class Demo:\n    def __init__(self):\n        self.button_states = Buttons(self)\n\n    def go(self):\n        self.button_states.ge",
  "get",
);

const button = option('BUTTON_TYPES["CON', "CONFIRM");
assert(button.apply === 'CONFIRM"]', "button completion should close quote and bracket");

const local = option(
  "WARM = (1.0, 0.5, 0.2)\n\ndef waves(t, x):\n    return t + x\n\nWA",
  "WARM",
);
assert(local.type === "constant", "uppercase document symbol should be a constant");
option(
  "WARM = (1.0, 0.5, 0.2)\n\ndef waves(t, x):\n    return t + x\n\nwa",
  "waves",
);
const topLevel = completions(
  "WARM = (1.0, 0.5, 0.2)\n\ndef waves(t, x):\n    local = t + x\n    return local\n\nlo",
);
assert(!topLevel.options.some((item) => item.label === "local"), "function locals must not leak to module scope");
assert(!topLevel.options.some((item) => item.label === "t"), "function inputs must not leak to module scope");
option(
  "def waves(t, x):\n    local = t + x\n    loc",
  "local",
);
const parentLocals = completions(
  "def outer():\n    def inner():\n        secret = 1\n        return secret\n    sec",
);
assert(
  !parentLocals.options.some((item) => item.label === "secret"),
  "nested-function locals must not leak to their parent function",
);
option(
  "def outer():\n    def inner():\n        secret = 1\n        sec",
  "secret",
);

const localAliasAtModule = completions(
  "def load():\n    import math as m\n    return m.pi\n\nm.si",
);
assert(
  !localAliasAtModule?.options.some((item) => item.label === "sin"),
  "function-local module aliases must not leak to module scope",
);
option(
  "def load():\n    import math as m\n    m.si",
  "sin",
);
option(
  "def outer():\n    import math as m\n    def inner():\n        m.si",
  "sin",
);
const childAliasAtParent = completions(
  "def outer():\n    def inner():\n        import math as m\n        return m.pi\n    m.si",
);
assert(
  !childAliasAtParent?.options.some((item) => item.label === "sin"),
  "nested-function module aliases must not leak to their parent function",
);
option(
  "import math as m\n\ndef render():\n    m.si",
  "sin",
);

assert(completions("# math.si") === null, "comments must not open code completions");
assert(completions('"ctx.ar') === null, "ordinary strings must not open ctx completions");
assert(completions('"BUTTON_TYPES[\\"CON') === null, "button-like text in a string must not complete");
assert(completions('# BUTTON_TYPES["CON') === null, "comments must not open button completions");
option('import math\nmarker = "#"; math.si', "sin");

const structure = learningStructure(`# demo\n# LEARN 2/15: Compare two waves.\n# HOW IT WORKS -- A LADDER\n# --- tweak me ---\n# --- try this ---\n`);
assert(structure.concept === "2/15 · Compare two waves.", "learning objective should retain progress");
assert(
  structure.sections.map((section) => section.label).join(",") === "idea,tweak me,try this",
  "program map should expose authored sections",
);

const ctxDoc = "def draw(self, ctx):\n    ctx.rectangle(-10, -10, 20, 20)";
const ctxState = EditorState.create({doc: ctxDoc, extensions: [python()]});
const ctxLineStart = ctxDoc.indexOf("ctx.rectangle");
const directNumbers = [...ctxDoc.slice(ctxLineStart).matchAll(/-?\d+/g)]
  .map((match) => ctxLineStart + match.index);
assert(
  directNumbers.every((pos) => isNumberAdjustable(ctxState, pos)),
  "every direct ctx argument should be an adjustable, labelled value",
);

const indexDoc = "BG = (0.1, 0.2, 0.3)  # RGB colour\ndef draw(self, ctx):\n    ctx.rgb(BG[0], BG[1], BG[2])";
const indexState = EditorState.create({doc: indexDoc, extensions: [python()]});
const indexLineStart = indexDoc.indexOf("ctx.rgb");
const indices = [...indexDoc.slice(indexLineStart).matchAll(/\d/g)]
  .map((match) => indexLineStart + match.index);
assert(
  indices.every((pos) => !isNumberAdjustable(indexState, pos)),
  "subscript indices nested inside ctx arguments must not become mystery knobs",
);

console.log("PASS: editor completions and learning structure");
