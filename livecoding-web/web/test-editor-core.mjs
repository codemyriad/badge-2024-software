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
