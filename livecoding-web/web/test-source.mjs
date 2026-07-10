import assert from "node:assert/strict";

import {
  EEPROM_BUDGET,
  hashText,
  slimPython,
  utf8Length,
} from "./src/source.js";

assert.equal(slimPython("x = 1\n"), "x = 1\n", "keep exactly one final newline");
assert.equal(slimPython("# header\n\n\nx = 1  \n"), "x = 1\n");
assert.equal(
  slimPython('DATA = """\n# this is data\n"""\n# discard me\n\n\nx = 1\n'),
  'DATA = """\n# this is data\n"""\n\nx = 1\n',
  "preserve comment-looking lines inside triple-quoted strings",
);
assert.equal(slimPython(""), "\n");

assert.equal(hashText("same"), hashText("same"));
assert.notEqual(hashText("same"), hashText("different"));
assert.equal(utf8Length("⬡"), 3);
assert.equal(EEPROM_BUDGET, 6500);

console.log("PASS: source helpers");
