import assert from "node:assert/strict";
import { EditorState } from "@codemirror/state";
import { python } from "@codemirror/lang-python";

import { badgeCompletions } from "./src/editor.js";

function complete(doc, explicit = false) {
  const state = EditorState.create({ doc, extensions: [python()] });
  return badgeCompletions({ state, pos: state.doc.length, explicit });
}

function labels(doc) {
  return complete(doc)?.options.map((option) => option.label) || [];
}

assert(labels("def draw(self, ctx):\n    ctx.ar").includes("arc"));
assert(labels("import math\nmath.si").includes("sin"));
assert.equal(complete("# math.si"), null, "comments are not completion contexts");
assert.equal(complete('message = "ctx.ar'), null, "ordinary strings are not ctx contexts");
assert.equal(
  complete('message = \'BUTTON_TYPES["CON'),
  null,
  "button-like prose inside a string is not code",
);
assert(labels('BUTTON_TYPES["CON').includes("CONFIRM"));

console.log("PASS: editor completion contexts");

// --- ctrl+click jump-to-definition ------------------------------------------

import { jumpTargetAt } from "./src/editor.js";

{
  const doc = `GRID = 24  # cells per side; drag GRID and the board rebuilds
SPREAD, DEPTH = 1.0, 2.0
def waves(t, i):
    dt = t * 2
    return dt + i
class App:
    def __init__(self):
        self.pal = GRID
    def update(self, delta):
        self.pal += delta
        return waves(self.pal, GRID)
import math
r = math.sin(GRID)
q = DEPTH
`;
  const state = EditorState.create({ doc, extensions: [python()] });
  const posOf = (needle, nth = 0) => {
    let i = -1;
    for (let k = 0; k <= nth; k++) i = doc.indexOf(needle, i + 1);
    assert(i >= 0, `test needle not found: ${needle}`);
    return i;
  };
  const defOf = (needle, nth = 0) => jumpTargetAt(state, posOf(needle, nth) + 1)?.def ?? null;

  // A module constant used inside a method resolves to its top-line assignment.
  assert.equal(defOf("GRID", 3)?.from, 0, "GRID usage in update -> module def");
  // A function used by name resolves to its def.
  assert.equal(defOf("waves(self.pal")?.from, posOf("waves"), "waves call -> def waves");
  // A parameter used in its own function resolves to that parameter.
  assert.equal(defOf("t * 2")?.from, posOf("(t, i)") + 1, "t -> waves' own param");
  // A local resolves to the assignment inside the same function.
  assert.equal(defOf("dt + i")?.from, posOf("dt = t"), "dt use -> local assignment");
  // self.attr resolves to the plain `self.attr = ...` (never the += mutation).
  assert.equal(defOf("pal += delta")?.from, posOf("pal = GRID"), "self.pal -> __init__ assignment");
  // Words in comments jump too -- the headers name the knobs.
  assert.equal(defOf("GRID and the board")?.from, 0, "comment mention -> def");
  // Clicking the definition itself is a no-op, not a jump in place.
  assert.equal(defOf("GRID"), null, "definition itself -> null");
  // Imported modules resolve to their import.
  assert.equal(defOf("math.sin")?.from, posOf("import math") + 7, "math use -> import");
  // Tuple-assignment targets are definitions.
  assert.equal(defOf("DEPTH\n")?.from, posOf("DEPTH"), "DEPTH use -> tuple target");
  // Attribute names without a self-assignment (math.sin) have nowhere to go.
  assert.equal(defOf("sin"), null, "foreign attribute -> null");
}

console.log("PASS: jump-to-definition targets");

// --- second batch: indent unit, input hygiene, hover docs, jump-back ---------

import { getIndentUnit } from "@codemirror/language";
import { insertNewlineAndIndent } from "@codemirror/commands";
import {
  houseIndent, cleanPastedText, badgeHoverInfo,
  jumpStack, performJump, jumpBack, escapeJumpBack,
} from "./src/editor.js";

{
  // Four-space indent: the facet reads 4, and Enter after a def indents 4.
  let state = EditorState.create({
    doc: "def draw(self, ctx):",
    selection: { anchor: 20 },
    extensions: [python(), houseIndent],
  });
  assert.equal(getIndentUnit(state), 4, "indent unit is four spaces");
  insertNewlineAndIndent({ state, dispatch: (tr) => { state = tr.state; } });
  assert(state.doc.toString().endsWith("\n    "), "Enter indents by four");
}

{
  // Input hygiene: typographic clothes come off, clean text passes through.
  assert.equal(cleanPastedText("‘x’ “y”"), "'x' \"y\"");
  assert.equal(cleanPastedText("a b c"), "a b c");
  assert.equal(cleanPastedText("z​‌‍﻿w"), "zw");
  assert.equal(cleanPastedText("3−2"), "3-2");
  const clean = 'GRID = 24  # "quotes" stay';
  assert.equal(cleanPastedText(clean), clean, "clean text is untouched");
}

console.log("PASS: indent unit and input hygiene");

{
  const doc = [
    "import math",
    "def draw(self, ctx):",
    "    ctx.rgb(1, 0, 0).arc(0, 0, 40, 0, 6.2832, True)",
    "    ctx.line_width = 3",
    "    # ctx.arc in a comment",
    "    x = math.sin(1)",
    "    tildagonos.leds[1] = (255, 0, 0)",
    "    b.get(BUTTON_TYPES[\"UP\"])",
    "    foo.arc(1)",
  ].join("\n");
  const state = EditorState.create({ doc, extensions: [python()] });
  const at = (needle, off = 1) => {
    const i = doc.indexOf(needle);
    assert(i >= 0, `needle missing: ${needle}`);
    return badgeHoverInfo(state, i + off);
  };
  // Chained ctx call: signature and doc surface on hover.
  const arc = at("arc(0, 0, 40");
  assert(arc?.title.includes("ctx.arc(x, y, radius"), "arc title has signature");
  assert(arc?.doc.includes("radians"), "arc doc mentions radians");
  // A property has no parens in its title.
  assert.equal(at("line_width")?.title, "ctx.line_width");
  // Comments and foreign receivers stay quiet.
  assert.equal(at("arc in a comment"), null, "comment hover is null");
  assert.equal(at("arc(1)"), null, "foo.arc is not ctx.arc");
  // math members, the LED ring, and BUTTON_TYPES are known.
  assert.equal(at("sin")?.title, "math.sin(...)");
  assert(at("leds[1]")?.doc.includes("12 ring LEDs"), "leds doc");
  assert(at("BUTTON_TYPES")?.doc.includes("CONFIRM"), "button names listed");
}

console.log("PASS: hover docs");

{
  const doc = "GRID = 24\ndef f():\n    return GRID\n";
  let state = EditorState.create({
    doc,
    selection: { anchor: doc.indexOf("GRID", 10) + 1 },
    extensions: [python(), jumpStack],
  });
  const view = { get state() { return state; }, dispatch: (spec) => { state = state.update(spec).state; } };

  // A jump selects the definition and records the origin.
  performJump(view, { def: { from: 0, to: 4 } });
  assert.equal(state.selection.main.from, 0, "jump selects the definition");
  assert.equal(state.field(jumpStack).length, 1, "origin recorded");

  // Escape returns while the selection still sits on the target...
  assert.equal(escapeJumpBack(view), true, "escape returns after a jump");
  assert.equal(state.selection.main.head, doc.indexOf("GRID", 10) + 1, "origin restored");
  assert.equal(state.field(jumpStack).length, 0, "stack popped");
  // ...but does nothing on an empty stack, so Escape keeps its defaults.
  assert.equal(escapeJumpBack(view), false, "empty stack yields Escape");
  assert.equal(jumpBack(view), false, "empty stack yields Alt-Left");

  // Moving off the target demotes Escape but not Alt-ArrowLeft.
  performJump(view, { def: { from: 0, to: 4 } });
  state = state.update({ selection: { anchor: doc.length - 1 } }).state;
  assert.equal(escapeJumpBack(view), false, "escape only fires on the target");
  assert.equal(jumpBack(view), true, "Alt-Left still returns");

  // Edits above the origin remap the remembered positions.
  performJump(view, { def: { from: 0, to: 4 } });
  state = state.update({ changes: { from: 0, to: 0, insert: "# banner\n" } }).state;
  jumpBack(view);
  assert.equal(state.selection.main.head, doc.indexOf("GRID", 10) + 1 + 9,
    "origin position mapped through the edit");
}

console.log("PASS: jump-back stack");
