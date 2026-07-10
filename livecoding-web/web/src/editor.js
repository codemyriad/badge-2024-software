// editor.js — live-editor pane: CodeMirror 6 + python + a house theme + lint +
// scrubbable number literals (Bret Victor style drag-to-change).
//
// Verified against pinned versions:
//   codemirror@6.0.2  @codemirror/state@6.7.1  @codemirror/view@6.43.5
//   @codemirror/language@6.12.4  @codemirror/lint@6.9.7
//   @codemirror/lang-python@6.2.1  @lezer/highlight@1.2.3

import {basicSetup} from "codemirror";
import {
  EditorView,
  ViewPlugin,
  Decoration,
  WidgetType,
  keymap,
  hoverTooltip,
} from "@codemirror/view";
import {indentWithTab} from "@codemirror/commands";
import {EditorState, Transaction, StateEffect, StateField} from "@codemirror/state";
import {python, pythonLanguage} from "@codemirror/lang-python";
import {syntaxTree, syntaxHighlighting, HighlightStyle} from "@codemirror/language";
import {tags as t} from "@lezer/highlight";
import {setDiagnostics, lintGutter} from "@codemirror/lint";

// ---------------------------------------------------------------------------
// 1. Tweakable number literals
//   desktop: drag a number to scrub it (clamped to its range), or
//            double-click it for a slider
//   mobile:  tap a number to open a slider
// Colour-channel numbers are skipped here — their swatch/picker covers them.
//
// A `MIN<var<MAX` annotation anywhere on the line sets the slider's range.
// With one number on the line the letter is usually `n` (`# 3<n<22`); with
// several, letters map to them left-to-right by position:
//   constants = (2.2, 3.3, 4.4)   # 1<a<5  3<b<10  0<c<1
// ---------------------------------------------------------------------------

// Find a plain decimal Number token at `pos`. Returns {from, to, text} with a
// leading unary minus folded in, or null for hex/exponent/complex literals.
function numberTokenAt(state, pos) {
  const tree = syntaxTree(state);
  let node = tree.resolveInner(pos, 1);
  if (
    node.name === "ArithOp" &&
    state.sliceDoc(node.from, node.to) === "-" &&
    node.parent?.name === "UnaryExpression"
  ) {
    const number = node.parent.getChild("Number");
    if (number) {
      const text = state.sliceDoc(node.parent.from, number.to);
      if (/^-?\d+(\.\d+)?$/.test(text)) {
        return {from: node.parent.from, to: number.to, text};
      }
    }
  }
  if (node.name !== "Number") node = tree.resolveInner(pos, -1);
  if (node.name !== "Number") return null;
  let {from, to} = node;
  // "-0.05" parses as UnaryExpression(ArithOp, Number): grab the minus too,
  // so scrubbing can cross zero.
  const parent = node.parent;
  if (parent && parent.name === "UnaryExpression" &&
      state.sliceDoc(parent.from, parent.from + 1) === "-") {
    from = parent.from;
  }
  const text = state.sliceDoc(from, to);
  // Only scrub plain ints/floats. Bail on 0xFF, 1e-3, 1_000, 3j, etc.
  if (!/^-?\d+(\.\d+)?$/.test(text)) return null;
  return {from, to, text};
}

// "0.35" -> {decimals: 2, step: 0.01}; "13" -> {decimals: 0, step: 1}.
// SCRUB_GAIN trades pixels for steps; raise DRAG_COARSENESS to e.g. 5 if you
// want 0.35 to move in 0.05 jumps instead of 0.01.
const PX_PER_STEP = 8;        // horizontal pixels per increment
const DRAG_COARSENESS = 1;    // multiply the base step (1 => last decimal place)
function stepInfo(text) {
  const dot = text.indexOf(".");
  const decimals = dot === -1 ? 0 : text.length - dot - 1;
  return {decimals, step: Math.pow(10, -decimals) * DRAG_COARSENESS};
}

function formatNumber(value, decimals) {
  // toFixed keeps the visual precision of the original literal ("0.35" stays
  // 2-decimal while scrubbing; "13" stays an int).
  let s = value.toFixed(decimals);
  if (s === "-0" || /^-0\.0+$/.test(s)) s = s.slice(1); // avoid "-0.00"
  return s;
}

// Decorate visible Number tokens so CSS can show an ew-resize cursor.
const scrubMark = Decoration.mark({class: "cm-scrubbable"});
const scrubHighlighter = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = this.compute(view); }
  update(u) {
    if (u.docChanged || u.viewportChanged) this.decorations = this.compute(u.view);
  }
  compute(view) {
    const marks = [];
    for (const {from, to} of view.visibleRanges) {
      syntaxTree(view.state).iterate({
        from, to,
        enter(node) {
          if (node.name === "Number") {
            const tok = numberTokenAt(view.state, node.from);
            if (tok && numberMeaning(view.state, tok)) {
              marks.push(scrubMark.range(tok.from, tok.to));
            }
          }
        },
      });
    }
    return Decoration.set(marks, true);
  }
}, {decorations: v => v.decorations});

const scrubTheme = EditorView.baseTheme({
  ".cm-scrubbable": {
    cursor: "ew-resize",
    textDecoration: "underline",
    textDecorationColor: "rgba(247, 140, 108, 0.35)",
    textDecorationThickness: "1px",
    textUnderlineOffset: "3px",
    // Kill the mobile double-tap-to-zoom delay so our own double-tap (which
    // opens the slider) fires promptly; normal scrolling is untouched.
    touchAction: "manipulation",
  },
  "&.cm-scrubbing, &.cm-scrubbing *": {cursor: "ew-resize !important"},
  ".cm-slider-pop": {
    position: "fixed",
    zIndex: "60",
    display: "flex",
    alignItems: "center",
    gap: "0.6rem",
    padding: "0.5rem 0.7rem",
    background: "#1d1d1d",
    border: "1px solid rgba(255,255,255,0.12)",
    borderRadius: "8px",
    boxShadow: "0 8px 26px rgba(0,0,0,0.5)",
    font: '13px "IBM Plex Sans", system-ui, sans-serif',
    color: "#e8e8e5",
  },
  ".cm-slider-pop input[type=range]": {
    width: "min(60vw, 220px)",
    accentColor: "#aecb3a",
    touchAction: "none",
  },
  ".cm-slider-name": {
    maxWidth: "10rem",
    color: "#c6c6c1",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  ".cm-slider-val": {
    minWidth: "3.2em",
    textAlign: "right",
    fontVariantNumeric: "tabular-nums",
    color: "#aecb3a",
    fontWeight: "600",
  },
});

// --- range annotations -----------------------------------------------------

// The plain int/float literals on `line`, left to right.
function lineNumberTokens(state, line) {
  const tokens = [];
  syntaxTree(state).iterate({
    from: line.from,
    to: line.to,
    enter(node) {
      if (node.name === "Number") {
        const tok = numberTokenAt(state, node.from);
        if (tok) tokens.push(tok);
      }
    },
  });
  return tokens;
}

// Map each annotated literal to its {min, max}. `n` targets the single value;
// otherwise a=1st, b=2nd, c=3rd, … The MIN/MAX live in a comment, so they are
// not Number tokens and never collide with the code literals.
function parseLineRanges(state, line) {
  const tokens = lineNumberTokens(state, line);
  const ranges = new Map(); // literal.from -> {min, max}
  const re = /(-?\d*\.?\d+)\s*<\s*([a-zA-Z])\s*<\s*(-?\d*\.?\d+)/g;
  let m;
  while ((m = re.exec(line.text))) {
    const min = parseFloat(m[1]);
    const max = parseFloat(m[3]);
    const letter = m[2].toLowerCase();
    let idx = letter === "n" && tokens.length === 1 ? 0 : letter.charCodeAt(0) - 97;
    if (idx >= 0 && idx < tokens.length && max > min) {
      ranges.set(tokens[idx].from, { min, max });
    }
  }
  return ranges;
}

function rangeForToken(state, tok) {
  const line = state.doc.lineAt(tok.from);
  return parseLineRanges(state, line).get(tok.from) || null;
}

// Scrubbing is useful only when the learner can tell what the value means.
// Author intent can be made visible by a range annotation, a named assignment,
// an explanatory comment, or a known API parameter. Unlabelled implementation
// literals remain ordinary editable code instead of becoming mystery knobs.
function numberMeaning(state, tok) {
  const range = rangeForToken(state, tok);
  const line = state.doc.lineAt(tok.from);
  const before = line.text.slice(0, tok.from - line.from);
  const hash = line.text.indexOf("#");
  const comment = hash >= 0 ? line.text.slice(hash + 1).trim() : "";
  const assignment = /^\s*([A-Za-z_]\w*)\s*=/.exec(line.text);
  const call = callArgumentAt(state, tok.from);
  let nearby = "";
  if (line.number > 1) {
    const previous = state.doc.line(line.number - 1).text.trim();
    if (previous.startsWith("#") && !/^-{3,}/.test(previous.slice(1).trim())) {
      nearby = previous.replace(/^#+\s*/, "");
    }
  }
  if (!range && !assignment && !comment && !call && !nearby) return null;
  return {
    range,
    name: assignment?.[1] || call?.parameter || null,
    role: call?.description || comment || nearby || null,
    call,
    expression: before.trim(),
  };
}

export function isNumberAdjustable(state, pos) {
  const token = numberTokenAt(state, pos);
  return Boolean(token && numberMeaning(state, token));
}

// A sensible slider range when the line carries no annotation.
function defaultRange(value) {
  if (value > 0 && value <= 1) return { min: 0, max: 1 };
  if (value === 0) return { min: 0, max: 1 };
  if (value > 0) return { min: 0, max: value * 4 };
  return { min: value * 4, max: 0 };
}

function decimalsForStep(step) {
  if (step >= 1) return 0;
  const s = step.toExponential(); // e.g. "1e-2"
  const exp = parseInt(s.slice(s.indexOf("e") + 1), 10);
  return Math.max(0, -exp);
}

// --- the slider popup (mobile double-tap) ----------------------------------

let activeSlider = null;
function closeActiveSlider() {
  if (activeSlider) activeSlider();
  activeSlider = null;
}

function openSlider(view, tok) {
  closeActiveSlider();
  const meaning = numberMeaning(view.state, tok);
  const decimals = stepInfo(tok.text).decimals;
  const startValue = parseFloat(tok.text);
  const rng = rangeForToken(view.state, tok) || defaultRange(startValue);
  // The starting value must fit inside the track.
  const lo = Math.min(rng.min, startValue);
  const hi = Math.max(rng.max, startValue);
  let step = decimals > 0 ? Math.pow(10, -Math.max(decimals, 2)) : 1;
  while ((hi - lo) / step > 2000) step *= 10; // keep the track manageable
  const outDecimals = Math.max(decimals, decimalsForStep(step));

  const from = tok.from;
  const original = tok.text;
  let currentText = original;

  const docMoved = () =>
    from + currentText.length > view.state.doc.length ||
    view.state.sliceDoc(from, from + currentText.length) !== currentText;

  const apply = (value, withHistory) => {
    if (docMoved()) return;
    const text = formatNumber(value, outDecimals);
    if (text === currentText && !withHistory) return;
    const spec = {
      changes: { from, to: from + currentText.length, insert: text },
      userEvent: "input.pick", // fast live-swap path, same as scrubbing
    };
    if (!withHistory) spec.annotations = Transaction.addToHistory.of(false);
    view.dispatch(spec);
    currentText = text;
  };

  const pop = document.createElement("div");
  pop.className = "cm-slider-pop";
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", `Adjust ${meaning?.name || "value"}`);
  const name = document.createElement("span");
  name.className = "cm-slider-name";
  name.textContent = meaning?.name || "value";
  if (meaning?.role) name.title = meaning.role;
  const range = document.createElement("input");
  range.type = "range";
  range.min = String(lo);
  range.max = String(hi);
  range.step = String(step);
  range.value = String(startValue);
  range.setAttribute("aria-label", meaning?.name || "value");
  const val = document.createElement("span");
  val.className = "cm-slider-val";
  val.textContent = formatNumber(startValue, outDecimals);
  pop.append(name, range, val);
  document.body.appendChild(pop);

  const coords = view.coordsAtPos(from);
  if (coords) {
    const w = pop.offsetWidth || 280;
    pop.style.left = Math.max(6, Math.min(coords.left, window.innerWidth - w - 6)) + "px";
    const below = coords.bottom + 8;
    pop.style.top =
      (below + pop.offsetHeight < window.innerHeight ? below : coords.top - pop.offsetHeight - 8) + "px";
  }

  range.addEventListener("input", () => {
    const v = parseFloat(range.value);
    val.textContent = formatNumber(v, outDecimals);
    apply(v, false);
  });

  const close = () => {
    document.removeEventListener("pointerdown", onOutside, true);
    pop.remove();
    // Collapse the whole session into one undo step.
    if (currentText !== original && !docMoved()) {
      const finalText = currentText;
      view.dispatch({
        changes: { from, to: from + finalText.length, insert: original },
        annotations: Transaction.addToHistory.of(false),
      });
      view.dispatch({
        changes: { from, to: from + original.length, insert: finalText },
        userEvent: "input.pick",
      });
    }
  };
  const onOutside = (e) => {
    if (!pop.contains(e.target)) closeActiveSlider();
  };
  // Defer so the tap that opened us doesn't immediately close it.
  setTimeout(() => document.addEventListener("pointerdown", onOutside, true), 0);

  activeSlider = close;
}

// A literal that is one channel of a colour swatch (an (r,g,b) tuple or a
// ctx.rgb/rgba call) is driven by the picker, not by the slider — leave it be.
function isColorLiteral(state, tok) {
  const line = state.doc.lineAt(tok.from);
  let hit = false;
  syntaxTree(state).iterate({
    from: line.from,
    to: line.to,
    enter(node) {
      if (hit) return false;
      let nums = null;
      if (node.name === "ArgList") {
        const call = node.node.parent;
        if (!call || call.name !== "CallExpression") return;
        const callee = state.sliceDoc(call.from, node.from);
        if (!/\.(rgb|rgba)$/.test(callee)) return;
        nums = colorNumbers(state, node.node, false);
      } else if (node.name === "TupleExpression") {
        nums = colorNumbers(state, node.node, true);
      }
      if (nums && nums.some((n) => n.from === tok.from)) hit = true;
    },
  });
  return hit;
}

// The slider is the "open a control on a number" gesture (mobile tap, desktop
// double-click). Colour channels are excluded — their swatch already covers it.
function maybeOpenSlider(view, tok) {
  if (isColorLiteral(view.state, tok) || !numberMeaning(view.state, tok)) return false;
  openSlider(view, tok);
  return true;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Two activations on the same literal within 400 ms = a double-click. Tracked
// manually rather than via the `dblclick` event, which preventDefault() on
// pointerdown can suppress.
let lastActFrom = -1;
let lastActAt = 0;
function isDoubleActivate(from) {
  const now = performance.now();
  const dbl = from === lastActFrom && now - lastActAt < 400;
  lastActFrom = dbl ? -1 : from;
  lastActAt = now;
  return dbl;
}

// --- pointer handler -------------------------------------------------------
// Desktop: drag a number to scrub it (clamped to its annotated range), or
// double-click for the slider. Mobile: a single tap opens the slider (a
// double-tap on a tiny literal was too hard to land twice).

const scrubDragHandler = EditorView.domEventHandlers({
  pointerdown(event, view) {
    if (event.button !== 0) return false;
    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (pos == null) return false;
    const tok = numberTokenAt(view.state, pos);
    if (!tok || !numberMeaning(view.state, tok)) return false;

    // Mobile: a tap (not a scroll) on a number opens its slider. Re-resolve
    // the token when the finger lifts so a slightly-off tap still counts.
    if (event.pointerType === "touch") {
      const sx = event.clientX;
      const sy = event.clientY;
      const from = tok.from;
      const onUp = (e) => {
        window.removeEventListener("pointerup", onUp, true);
        window.removeEventListener("pointercancel", onUp, true);
        if (e.pointerType && e.pointerType !== "touch") return;
        if (Math.hypot(e.clientX - sx, e.clientY - sy) > 10) return; // a scroll
        const p = view.posAtCoords({ x: e.clientX, y: e.clientY });
        const t = p != null ? numberTokenAt(view.state, p) : null;
        if (t && t.from === from) maybeOpenSlider(view, t);
      };
      // Capture phase so CodeMirror's own touch handling can't swallow it.
      window.addEventListener("pointerup", onUp, true);
      window.addEventListener("pointercancel", onUp, true);
      return false; // let the tap place the cursor / a drag scroll
    }

    // Desktop mouse / pen: a double-click opens the slider; otherwise drag.
    event.preventDefault();
    if (isDoubleActivate(tok.from)) {
      maybeOpenSlider(view, tok);
      return true;
    }
    const range = rangeForToken(view.state, tok); // clamp the drag if annotated
    const startX = event.clientX;
    const original = tok.text;
    const { decimals, step } = stepInfo(original);
    const startValue = parseFloat(original);
    const from = tok.from;
    let currentText = original;
    let moved = false;

    const teardown = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      view.dom.classList.remove("cm-scrubbing");
    };

    const docMoved = () =>
      from + currentText.length > view.state.doc.length ||
      view.state.sliceDoc(from, from + currentText.length) !== currentText;

    const onMove = (e) => {
      const dx = e.clientX - startX;
      if (!moved && Math.abs(dx) < 3) return; // click vs drag threshold
      moved = true;
      if (docMoved()) return teardown();
      view.dom.classList.add("cm-scrubbing");
      let gain = step; // Shift = 10x finer, Alt = 10x coarser
      if (e.shiftKey) gain = step / 10;
      if (e.altKey) gain = step * 10;
      let value = startValue + Math.round(dx / PX_PER_STEP) * gain;
      if (range) value = clamp(value, range.min, range.max);
      const text = formatNumber(value, e.shiftKey ? decimals + 1 : decimals);
      if (text === currentText) return;
      view.dispatch({
        changes: { from, to: from + currentText.length, insert: text },
        annotations: Transaction.addToHistory.of(false),
        userEvent: "input.scrub",
      });
      currentText = text;
    };

    const onUp = () => {
      teardown();
      if (!moved) {
        view.dispatch({ selection: { anchor: pos } });
        view.focus();
        return;
      }
      if (currentText !== original && !docMoved()) {
        // Collapse the drag into a single undoable change.
        view.dispatch({
          changes: { from, to: from + currentText.length, insert: original },
          annotations: Transaction.addToHistory.of(false),
        });
        view.dispatch({
          changes: { from, to: from + original.length, insert: currentText },
          userEvent: "input.scrub",
        });
      }
    };

    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return true;
  },
});

export const scrubbableNumbers = [scrubHighlighter, scrubTheme, scrubDragHandler];

// ---------------------------------------------------------------------------
// 1b. Colour swatches
//
// Three number literals that form a colour — ctx.rgb(r, g, b) /
// ctx.rgba(r, g, b, a) arguments, or a bare (r, g, b) tuple with every value
// in 0..1 — get a clickable swatch. Clicking opens the native colour picker;
// picking rewrites the three literals live (same fast path as scrubbing).
// ---------------------------------------------------------------------------

// Collect [{from, to, text}] for the leading three plain Number children of
// a node, or null. exact3: the node must contain exactly three values
// (a bare colour tuple); otherwise only the first three must be numbers
// (rgb/rgba args — alpha may be a variable).
function colorNumbers(state, node, exact3) {
  const kids = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name === "(" || child.name === ")" || child.name === ",") continue;
    kids.push(child);
  }
  if (exact3 ? kids.length !== 3 : kids.length < 3) return null;
  const three = kids.slice(0, 3);
  if (!three.every((k) => k.name === "Number")) return null;
  const nums = three.map((k) => ({from: k.from, to: k.to,
                                  text: state.sliceDoc(k.from, k.to)}));
  for (const n of nums) {
    if (!/^\d+(\.\d+)?$/.test(n.text)) return null;
    if (parseFloat(n.text) > 1.0) return null;
  }
  return nums;
}

// Find colour groups in the visible ranges: {pos, nums, hex}
function findColorGroups(view) {
  const groups = [];
  const {state} = view;
  for (const {from, to} of view.visibleRanges) {
    syntaxTree(state).iterate({
      from, to,
      enter(node) {
        let nums = null;
        if (node.name === "ArgList") {
          const call = node.node.parent;
          if (!call || call.name !== "CallExpression") return;
          const callee = state.sliceDoc(call.from, node.from);
          if (!/\.(rgb|rgba)$/.test(callee)) return;
          nums = colorNumbers(state, node.node, false);
        } else if (node.name === "TupleExpression") {
          nums = colorNumbers(state, node.node, true);
        }
        if (!nums) return;
        const hex = "#" + nums.map((n) => {
          const v = Math.round(Math.min(1, Math.max(0, parseFloat(n.text))) * 255);
          return v.toString(16).padStart(2, "0");
        }).join("");
        groups.push({pos: nums[0].from, nums, hex});
      },
    });
  }
  return groups;
}

function formatChannel(v) {
  let s = v.toFixed(2);
  if (s.endsWith("0")) s = s.slice(0, -1);   // "1.00" -> "1.0", "0.50" -> "0.5"
  return s;
}

class SwatchWidget extends WidgetType {
  constructor(hex, nums) {
    super();
    this.hex = hex;
    this.nums = nums;
  }

  eq(other) {
    return other.hex === this.hex && other.nums[0].from === this.nums[0].from;
  }

  toDOM(view) {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "cm-color-swatch";
    el.style.background = this.hex;
    el.title = "pick a colour";
    el.setAttribute("aria-label", `Pick colour ${this.hex}`);
    el.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      openPicker(view, el, this.hex, this.nums);
    });
    el.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter") return;
      ev.preventDefault();
      ev.stopPropagation();
      el.click();
    });
    return el;
  }

  ignoreEvent() {
    return true;
  }
}

function openPicker(view, anchor, hex, nums) {
  const input = document.createElement("input");
  input.type = "color";
  input.className = "cm-color-input";
  input.value = hex;
  const rect = anchor.getBoundingClientRect();
  input.style.position = "fixed";
  input.style.left = rect.left + "px";
  input.style.top = rect.bottom + "px";
  input.style.opacity = "0";
  input.style.width = "1px";
  input.style.height = "1px";
  document.body.appendChild(input);

  // Track each literal's live range: lengths change as we rewrite them.
  const current = nums.map((n) => ({from: n.from, text: n.text}));
  const original = nums.map((n) => n.text);

  const docMoved = () =>
    current.some((c) =>
      c.from + c.text.length > view.state.doc.length ||
      view.state.sliceDoc(c.from, c.from + c.text.length) !== c.text);

  // Replace the three literals in one transaction and update the tracked
  // ranges (CodeMirror maps the simultaneous changes; only lengths shift).
  const rewrite = (texts, withHistory) => {
    if (docMoved()) return false;
    const spec = {
      changes: current.map((c, i) => ({
        from: c.from,
        to: c.from + c.text.length,
        insert: texts[i],
      })),
      userEvent: "input.scrub",
    };
    if (!withHistory) spec.annotations = Transaction.addToHistory.of(false);
    view.dispatch(spec);
    let shift = 0;
    for (let i = 0; i < 3; i++) {
      current[i].from += shift;
      shift += texts[i].length - current[i].text.length;
      current[i].text = texts[i];
    }
    return true;
  };

  const hexToTexts = (value) =>
    [1, 3, 5].map((i) => formatChannel(parseInt(value.slice(i, i + 2), 16) / 255));

  input.addEventListener("input", () => rewrite(hexToTexts(input.value), false));
  input.addEventListener("change", () => {
    // Collapse the whole picking session into one undoable change: silently
    // restore the originals, then re-apply the final colour WITH history.
    if (current.some((c, i) => c.text !== original[i])) {
      const finals = current.map((c) => c.text);
      if (rewrite(original.slice(), false)) rewrite(finals, true);
    }
    input.remove();
  });
  // Open the native picker. showPicker() is the API that actually works on
  // mobile — a programmatic input.click() opens nothing there. Both need the
  // live user gesture we're inside (this runs synchronously from button click).
  try {
    if (typeof input.showPicker === "function") input.showPicker();
    else input.click();
  } catch {
    input.click();
  }
}

const swatchPlugin = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = this.compute(view); }
  update(u) {
    if (u.docChanged || u.viewportChanged) this.decorations = this.compute(u.view);
  }
  compute(view) {
    const widgets = findColorGroups(view).map((g) =>
      Decoration.widget({widget: new SwatchWidget(g.hex, g.nums), side: -1})
        .range(g.pos));
    return Decoration.set(widgets, true);
  }
}, {decorations: (v) => v.decorations});

const swatchTheme = EditorView.baseTheme({
  ".cm-color-swatch": {
    display: "inline-block",
    width: "0.9em",
    height: "0.9em",
    borderRadius: "3px",
    border: "1px solid rgba(255,255,255,0.4)",
    padding: "0",
    marginRight: "5px",
    verticalAlign: "-0.12em",
    cursor: "pointer",
    touchAction: "none",
  },
  // A tiny inline chip is a hard tap target — enlarge it on touch screens.
  "@media (pointer: coarse)": {
    ".cm-color-swatch": {
      width: "1.35em",
      height: "1.35em",
      verticalAlign: "-0.35em",
      marginRight: "7px",
    },
  },
});

export const colorSwatches = [swatchPlugin, swatchTheme];

// ---------------------------------------------------------------------------
// 1c. Pick-one groups — "comment/uncomment to switch", made clickable
//
// A run of adjacent lines at the same indent, each tagged with a `#: label`
// marker, is a radio group: exactly the uncommented one runs, the rest are
// commented out. Clicking a choice comments the active line and uncomments
// the clicked one — one transaction, so the badge swaps to it live. It stays
// plain Python: `#: label` is just a comment, and you can still edit any line
// or comment them yourself.
//
//     return math.sin(t + x)          #: waves      <- runs
//     # return math.sin(t * 2 + i)    #: spin       <- click to run
// ---------------------------------------------------------------------------

// Parse one line. Returns {indent, commented, marker} where marker is the
// index of "#:" in the line, or null if it isn't a choice line.
function parseChoiceLine(text) {
  const marker = text.indexOf("#:");
  if (marker < 0) return null;
  const head = text.slice(0, marker);
  // head is: <indent>[# ]<code with at least one non-space char><spaces>
  const m = /^(\s*)(#\s?)?(\S.*\S|\S)\s*$/.exec(head);
  if (!m) return null;
  const label = text.slice(marker + 2).trim();
  if (!label) return null;
  return { indent: m[1], commented: !!m[2], marker, label };
}

// The line numbers (1-based) of the choice group containing `lineNo`, or null
// if that line isn't part of a group of 2+ at a consistent indent.
function choiceGroupAt(state, lineNo) {
  const here = parseChoiceLine(state.doc.line(lineNo).text);
  if (!here) return null;
  const lines = [lineNo];
  for (let n = lineNo - 1; n >= 1; n--) {
    const p = parseChoiceLine(state.doc.line(n).text);
    if (!p || p.indent !== here.indent) break;
    lines.unshift(n);
  }
  for (let n = lineNo + 1; n <= state.doc.lines; n++) {
    const p = parseChoiceLine(state.doc.line(n).text);
    if (!p || p.indent !== here.indent) break;
    lines.push(n);
  }
  return lines.length >= 2 ? lines : null;
}

class PickWidget extends WidgetType {
  constructor(active, label, lineNo) {
    super();
    this.active = active;
    this.label = label;
    this.lineNo = lineNo;
  }
  eq(o) {
    return o.active === this.active && o.label === this.label && o.lineNo === this.lineNo;
  }
  toDOM(view) {
    const el = document.createElement("button");
    el.type = "button";
    el.className = "cm-pick" + (this.active ? " cm-pick-on" : "");
    el.textContent = (this.active ? "◉ " : "○ ") + this.label;
    el.title = this.active ? "running — tap another to switch" : `tap to run: ${this.label}`;
    el.setAttribute("aria-label", `${this.label}${this.active ? ", running" : ", run this choice"}`);
    el.setAttribute("aria-pressed", String(this.active));
    el.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      pickChoice(view, this.lineNo);
    });
    el.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter") return;
      ev.preventDefault();
      ev.stopPropagation();
      el.click();
    });
    return el;
  }
  ignoreEvent() {
    return true;
  }
}

// Activate the choice on `lineNo`: uncomment it, comment every other active
// line in its group. One transaction => the editor's change listener fires
// once and the badge swaps live.
function pickChoice(view, lineNo) {
  const group = choiceGroupAt(view.state, lineNo);
  if (!group) return;
  const changes = [];
  for (const n of group) {
    const line = view.state.doc.line(n);
    const p = parseChoiceLine(line.text);
    if (!p) continue;
    const shouldComment = n !== lineNo;
    if (shouldComment && !p.commented) {
      const at = line.from + p.indent.length;
      changes.push({ from: at, to: at, insert: "# " });
    } else if (!shouldComment && p.commented) {
      const at = line.from + p.indent.length;
      const rm = /^#\s?/.exec(line.text.slice(p.indent.length))[0].length;
      changes.push({ from: at, to: at + rm, insert: "" });
    }
  }
  if (changes.length) view.dispatch({ changes, userEvent: "input.pick" });
}

const pickPlugin = ViewPlugin.fromClass(
  class {
    constructor(view) {
      this.decorations = this.compute(view);
    }
    update(u) {
      if (u.docChanged || u.viewportChanged) this.decorations = this.compute(u.view);
    }
    compute(view) {
      const { state } = view;
      const marks = [];
      const seen = new Set();
      for (const { from, to } of view.visibleRanges) {
        let lineNo = state.doc.lineAt(from).number;
        const lastLine = state.doc.lineAt(to).number;
        for (; lineNo <= lastLine; lineNo++) {
          if (seen.has(lineNo)) continue;
          const group = choiceGroupAt(state, lineNo);
          if (!group) continue;
          for (const n of group) {
            seen.add(n);
            const line = state.doc.line(n);
            const p = parseChoiceLine(line.text);
            const start = line.from + p.marker;
            marks.push(
              Decoration.replace({
                widget: new PickWidget(!p.commented, p.label, n),
              }).range(start, line.to)
            );
          }
        }
      }
      marks.sort((a, b) => a.from - b.from);
      return Decoration.set(marks);
    }
  },
  { decorations: (v) => v.decorations }
);

const pickTheme = EditorView.baseTheme({
  ".cm-pick": {
    cursor: "pointer",
    fontSize: "0.85em",
    padding: "0.1em 0.5em",
    marginLeft: "0.3em",
    borderRadius: "999px",
    border: "1px solid rgba(255,255,255,0.18)",
    color: "#9a9a95",
    userSelect: "none",
    touchAction: "none",
    fontFamily: "inherit",
    background: "transparent",
    lineHeight: "inherit",
  },
  ".cm-pick:hover": { borderColor: "rgba(255,255,255,0.4)", color: "#e8e8e5" },
  ".cm-pick-on": {
    color: "#10130a",
    background: "#aecb3a",
    borderColor: "#aecb3a",
    fontWeight: "600",
  },
});

export const pickGroups = [pickPlugin, pickTheme];

// ---------------------------------------------------------------------------
// 1d. Boolean toggles — click a `FLAG = True/False` constant to flip it.
//
// Only bare-name assignments (`WOBBLE = True`) get the affordance — not every
// True/False in the file. A `ctx.arc(..., True)` argument or a `self.x = False`
// in __init__ is not something you'd want to flip with a stray click.
// ---------------------------------------------------------------------------
class BoolWidget extends WidgetType {
  constructor(from, to, value) {
    super();
    this.from = from;
    this.to = to;
    this.value = value;
  }
  eq(other) {
    return other.from === this.from && other.to === this.to && other.value === this.value;
  }
  toDOM(view) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "cm-bool";
    button.textContent = this.value;
    button.setAttribute("aria-label", `Set flag to ${this.value === "True" ? "False" : "True"}`);
    button.setAttribute("aria-pressed", String(this.value === "True"));
    const activate = (event) => {
      event.preventDefault();
      event.stopPropagation();
      view.dispatch({
        changes: {
          from: this.from,
          to: this.to,
          insert: this.value === "True" ? "False" : "True",
        },
        userEvent: "input.pick",
      });
    };
    button.addEventListener("click", activate);
    button.addEventListener("keydown", (event) => {
      if (event.key !== "Enter") return;
      event.preventDefault();
      event.stopPropagation();
      button.click();
    });
    return button;
  }
  ignoreEvent() {
    return true;
  }
}

// True if `node` (a Boolean) is the value of a top-levelish `NAME = True/False`.
function isFlagAssignment(node) {
  const parent = node.parent;
  if (!parent || parent.name !== "AssignStatement") return false;
  const first = parent.firstChild;
  return first && first.name === "VariableName";
}

const boolHighlighter = ViewPlugin.fromClass(
  class {
    constructor(view) {
      this.decorations = this.compute(view);
    }
    update(u) {
      if (u.docChanged || u.viewportChanged) this.decorations = this.compute(u.view);
    }
    compute(view) {
      const marks = [];
      for (const { from, to } of view.visibleRanges) {
        syntaxTree(view.state).iterate({
          from,
          to,
          enter(node) {
            if (node.name === "Boolean" && isFlagAssignment(node.node)) {
              const value = view.state.sliceDoc(node.from, node.to);
              marks.push(
                Decoration.replace({widget: new BoolWidget(node.from, node.to, value)})
                  .range(node.from, node.to)
              );
            }
          },
        });
      }
      return Decoration.set(marks);
    }
  },
  { decorations: (v) => v.decorations }
);

const boolTheme = EditorView.baseTheme({
  ".cm-bool": {
    cursor: "pointer",
    padding: "0",
    border: "0",
    borderBottom: "1px dotted currentColor",
    borderRadius: "0",
    background: "transparent",
    color: "#f78c6c",
    font: "inherit",
    lineHeight: "inherit",
    touchAction: "none",
  },
});

export const boolToggles = [boolHighlighter, boolTheme];

// ---------------------------------------------------------------------------
// 1e. Badge-aware autocomplete
//
// Static analysis can't know these types, but WE do: every badge app is
// `def draw(self, ctx)` — `ctx` is the firmware's uctx wrapper (and its
// drawing methods return self, so the type survives chaining) — and button
// polls always index BUTTON_TYPES. The member lists mirror overlay/ctx.py,
// which mirrors the firmware.
// ---------------------------------------------------------------------------

// {label, sig, doc, boost?} — sig=null marks a property, sig "" a no-arg call.
const CTX_MEMBERS = [
  {label: "rgb", sig: "(r, g, b)", doc: "set the colour, channels 0..1", boost: 3},
  {label: "rgba", sig: "(r, g, b, a)", doc: "colour with alpha, 0..1", boost: 3},
  {label: "gray", sig: "(v)", doc: "grayscale colour, 0..1"},
  {label: "rectangle", sig: "(x, y, w, h)", doc: "path a rectangle (screen is -120..120)", boost: 2},
  {label: "round_rectangle", sig: "(x, y, w, h, radius)", doc: "path a rounded rectangle"},
  {label: "arc", sig: "(x, y, radius, from, to, clockwise)", doc: "path an arc; angles in radians (full circle: 0, 6.2832, True)", boost: 2},
  {label: "move_to", sig: "(x, y)", doc: "start a path segment", boost: 2},
  {label: "line_to", sig: "(x, y)", doc: "path a line from the current point", boost: 2},
  {label: "rel_move_to", sig: "(dx, dy)", doc: "move_to, relative to the current point"},
  {label: "rel_line_to", sig: "(dx, dy)", doc: "line_to, relative to the current point"},
  {label: "curve_to", sig: "(c1x, c1y, c2x, c2y, x, y)", doc: "cubic bézier to x,y"},
  {label: "quad_to", sig: "(cx, cy, x, y)", doc: "quadratic bézier to x,y"},
  {label: "rel_curve_to", sig: "(c1x, c1y, c2x, c2y, dx, dy)", doc: "cubic bézier, relative"},
  {label: "rel_quad_to", sig: "(cx, cy, dx, dy)", doc: "quadratic bézier, relative"},
  {label: "begin_path", sig: "", doc: "drop the current path"},
  {label: "close_path", sig: "", doc: "close the current subpath"},
  {label: "fill", sig: "", doc: "fill the current path", boost: 3},
  {label: "stroke", sig: "", doc: "stroke the current path", boost: 3},
  {label: "clip", sig: "", doc: "clip further drawing to the current path"},
  {label: "text", sig: "(s)", doc: "draw text at the current point", boost: 2},
  {label: "text_width", sig: "(s)", doc: "measured width of s in the current font"},
  {label: "save", sig: "", doc: "push graphics state (pair with restore)", boost: 2},
  {label: "restore", sig: "", doc: "pop graphics state", boost: 2},
  {label: "translate", sig: "(x, y)", doc: "move the origin"},
  {label: "scale", sig: "(sx, sy)", doc: "scale the coordinate system"},
  {label: "rotate", sig: "(radians)", doc: "rotate the coordinate system"},
  {label: "image", sig: "(path, x, y, w, h)", doc: "draw an image file"},
  {label: "linear_gradient", sig: "(x0, y0, x1, y1)", doc: "gradient fill source; add_stop to colour it"},
  {label: "radial_gradient", sig: "(x0, y0, r0, x1, y1, r1)", doc: "radial gradient fill source"},
  {label: "conic_gradient", sig: "(cx, cy, start_angle, cycles)", doc: "conic gradient fill source"},
  {label: "add_stop", sig: "(pos, color, alpha)", doc: "add a gradient stop, pos 0..1"},
  {label: "logo", sig: "(x, y, dim)", doc: "the ctx logo"},
  {label: "line_width", sig: null, doc: "stroke width in px", boost: 2},
  {label: "font_size", sig: null, doc: "text size in px", boost: 2},
  {label: "font", sig: null, doc: "font name (get_font_name lists them)"},
  {label: "text_align", sig: null, doc: "LEFT / CENTER / RIGHT / END", boost: 1},
  {label: "text_baseline", sig: null, doc: "TOP / HANGING / MIDDLE / BOTTOM"},
  {label: "global_alpha", sig: null, doc: "0..1 alpha applied to everything"},
  {label: "image_smoothing", sig: null, doc: "bilinear filtering for images (0/1)"},
  {label: "x", sig: null, doc: "current point x (read-only)"},
  {label: "y", sig: null, doc: "current point y (read-only)"},
];

const CTX_CONSTANTS = [
  "LEFT", "RIGHT", "CENTER", "END", "TOP", "HANGING", "MIDDLE", "BOTTOM",
  "CLEAR", "BEVEL", "NONE", "COPY",
];

const BUTTON_NAMES = ["UP", "DOWN", "LEFT", "RIGHT", "CONFIRM", "CANCEL"];

const MATH_MEMBERS = [
  {label: "pi", sig: null, doc: "pi, the half-turn constant (3.14159...)"},
  {label: "tau", sig: null, doc: "tau, one full turn in radians (6.28318...)"},
  {label: "e", sig: null, doc: "Euler's number (2.71828...)"},
  {label: "inf", sig: null, doc: "positive infinity"},
  {label: "nan", sig: null, doc: "not-a-number value"},
  {label: "sin", sig: "(radians)", defaults: ["0.0"], doc: "sine: a smooth wave from -1 to 1"},
  {label: "cos", sig: "(radians)", defaults: ["0.0"], doc: "cosine: sine shifted by a quarter turn"},
  {label: "tan", sig: "(radians)", defaults: ["0.0"], doc: "tangent of an angle in radians"},
  {label: "asin", sig: "(value)", defaults: ["0.0"], doc: "angle whose sine is value (-1..1)"},
  {label: "acos", sig: "(value)", defaults: ["0.0"], doc: "angle whose cosine is value (-1..1)"},
  {label: "atan", sig: "(value)", defaults: ["0.0"], doc: "angle whose tangent is value"},
  {label: "atan2", sig: "(y, x)", defaults: ["0.0", "1.0"], doc: "angle from the origin to the point x,y"},
  {label: "sqrt", sig: "(value)", defaults: ["1.0"], doc: "square root of a non-negative value"},
  {label: "pow", sig: "(base, exponent)", defaults: ["2", "2"], doc: "base raised to exponent"},
  {label: "exp", sig: "(value)", defaults: ["1.0"], doc: "e raised to value"},
  {label: "log", sig: "(value)", defaults: ["1.0"], doc: "natural logarithm"},
  {label: "floor", sig: "(value)", defaults: ["1.5"], doc: "round down to an integer"},
  {label: "ceil", sig: "(value)", defaults: ["1.5"], doc: "round up to an integer"},
  {label: "fabs", sig: "(value)", defaults: ["-1.0"], doc: "absolute floating-point value"},
  {label: "fmod", sig: "(value, divisor)", defaults: ["5.0", "2.0"], doc: "floating-point remainder"},
  {label: "trunc", sig: "(value)", defaults: ["1.5"], doc: "discard the fractional part"},
  {label: "radians", sig: "(degrees)", defaults: ["180"], doc: "convert degrees to radians"},
  {label: "degrees", sig: "(radians)", defaults: ["3.14159"], doc: "convert radians to degrees"},
  {label: "hypot", sig: "(x, y)", defaults: ["3", "4"], doc: "distance from the origin to x,y"},
  {label: "copysign", sig: "(value, sign)", defaults: ["1.0", "-1.0"], doc: "value with sign's positive or negative sign"},
  {label: "isnan", sig: "(value)", defaults: ["0.0"], doc: "whether value is not-a-number"},
  {label: "isinf", sig: "(value)", defaults: ["0.0"], doc: "whether value is infinite"},
];

const RANDOM_MEMBERS = [
  {label: "random", sig: "()", defaults: [], doc: "a random float from 0 up to 1"},
  {label: "uniform", sig: "(low, high)", defaults: ["0.0", "1.0"], doc: "a random float between low and high"},
  {label: "randint", sig: "(low, high)", defaults: ["0", "10"], doc: "a random integer including both limits"},
  {label: "randrange", sig: "(stop)", defaults: ["10"], doc: "a random integer from range(stop)"},
  {label: "choice", sig: "(items)", defaults: ["[0, 1]"], doc: "one random item from a non-empty collection"},
  {label: "shuffle", sig: "(items)", defaults: ["items"], doc: "randomly reorder a list in place"},
  {label: "seed", sig: "(value)", defaults: ["1"], doc: "restart the repeatable random sequence"},
  {label: "getrandbits", sig: "(bits)", defaults: ["8"], doc: "an integer with the requested number of random bits"},
];

const IMU_MEMBERS = [
  {label: "acc_read", sig: "()", defaults: [], doc: "(x, y, z) acceleration in metres per second squared"},
  {label: "gyro_read", sig: "()", defaults: [], doc: "(x, y, z) rotation rate in degrees per second"},
  {label: "pressure_read", sig: "()", defaults: [], doc: "(pressure in Pa, temperature in degrees C)"},
  {label: "step_counter_read", sig: "()", defaults: [], doc: "current hardware step count"},
];

const EVENTBUS_MEMBERS = [
  {label: "emit", sig: "(event)", defaults: ["event"], doc: "send an event to every registered handler"},
  {label: "emit_async", sig: "(event)", defaults: ["event"], doc: "send an event and await asynchronous handlers"},
  {label: "on", sig: "(event_type, handler, app)", defaults: ["Event", "self.handle_event", "self"], doc: "register a synchronous event handler"},
  {label: "on_async", sig: "(event_type, handler, app)", defaults: ["Event", "self.handle_event", "self"], doc: "register an asynchronous event handler"},
  {label: "remove", sig: "(event_type, handler, app)", defaults: ["Event", "self.handle_event", "self"], doc: "remove one event handler"},
  {label: "deregister", sig: "(app)", defaults: ["self"], doc: "remove every handler owned by an app"},
];

const BUTTON_MEMBERS = [
  {label: "get", sig: "(button, default=None)", defaults: ['BUTTON_TYPES["CONFIRM"]'], doc: "whether a logical badge button is currently held"},
  {label: "clear", sig: "()", defaults: [], doc: "forget held buttons until fresh input arrives"},
  {label: "__getitem__", sig: "(button)", defaults: ['BUTTON_TYPES["CONFIRM"]'], doc: "read a button with square-bracket syntax"},
];

const APP_MEMBERS = [
  {label: "minimise", sig: "()", defaults: [], doc: "leave this app and return to the badge menu"},
  {label: "update", sig: "(delta)", defaults: ["delta"], doc: "advance app state; delta is elapsed milliseconds"},
  {label: "draw", sig: "(ctx)", defaults: ["ctx"], doc: "draw the current app state"},
  {label: "draw_overlays", sig: "(ctx)", defaults: ["ctx"], doc: "draw this app's overlay components"},
  {label: "background_update", sig: "(delta)", defaults: ["delta"], doc: "advance state while the app is not foregrounded"},
  {label: "overlays", sig: null, doc: "components drawn on top of the app"},
];

const LIST_MEMBERS = [
  {label: "append", sig: "(item)", defaults: ["item"], doc: "add one item to the end"},
  {label: "extend", sig: "(items)", defaults: ["[]"], doc: "add every item from another collection"},
  {label: "insert", sig: "(index, item)", defaults: ["0", "item"], doc: "add an item at a chosen position"},
  {label: "pop", sig: "(index=-1)", defaults: [], doc: "remove and return an item (the last by default)"},
  {label: "remove", sig: "(item)", defaults: ["item"], doc: "remove the first equal item"},
  {label: "clear", sig: "()", defaults: [], doc: "remove every item"},
  {label: "sort", sig: "()", defaults: [], doc: "sort this list in place"},
  {label: "reverse", sig: "()", defaults: [], doc: "reverse this list in place"},
  {label: "copy", sig: "()", defaults: [], doc: "make a shallow copy"},
  {label: "index", sig: "(item)", defaults: ["item"], doc: "position of the first equal item"},
  {label: "count", sig: "(item)", defaults: ["item"], doc: "number of equal items"},
];

const DICT_MEMBERS = [
  {label: "get", sig: "(key, default=None)", defaults: ['"key"'], doc: "value for key, or a default when missing"},
  {label: "items", sig: "()", defaults: [], doc: "key/value pairs"},
  {label: "keys", sig: "()", defaults: [], doc: "all keys"},
  {label: "values", sig: "()", defaults: [], doc: "all values"},
  {label: "update", sig: "(other)", defaults: ["{}"], doc: "copy key/value pairs from another mapping"},
  {label: "pop", sig: "(key)", defaults: ['"key"'], doc: "remove and return the value for key"},
  {label: "setdefault", sig: "(key, default=None)", defaults: ['"key"'], doc: "read a value, inserting a default when missing"},
  {label: "clear", sig: "()", defaults: [], doc: "remove every key/value pair"},
  {label: "copy", sig: "()", defaults: [], doc: "make a shallow copy"},
];

const STRING_MEMBERS = [
  {label: "split", sig: "(separator=None)", defaults: [], doc: "break text into a list of pieces"},
  {label: "join", sig: "(items)", defaults: ["[]"], doc: "join text items with this string between them"},
  {label: "strip", sig: "()", defaults: [], doc: "remove whitespace from both ends"},
  {label: "lower", sig: "()", defaults: [], doc: "lowercase copy"},
  {label: "upper", sig: "()", defaults: [], doc: "uppercase copy"},
  {label: "replace", sig: "(old, new)", defaults: ['"old"', '"new"'], doc: "copy with matching text replaced"},
  {label: "startswith", sig: "(prefix)", defaults: ['"prefix"'], doc: "whether this text begins with prefix"},
  {label: "endswith", sig: "(suffix)", defaults: ['"suffix"'], doc: "whether this text ends with suffix"},
  {label: "format", sig: "(*values)", defaults: ["value"], doc: "fill replacement fields in this text"},
];

// Complete operations, not dangling opening parentheses. The first accepted
// completion is immediately runnable and visible; learners can then react to
// it by adjusting the labelled arguments.
const CTX_DEFAULTS = {
  rgb: "rgb(1.0, 0.45, 0.15)",
  rgba: "rgba(1.0, 0.45, 0.15, 0.8)",
  gray: "gray(0.8)",
  rectangle: "rectangle(-40, -30, 80, 60).fill()",
  round_rectangle: "round_rectangle(-40, -30, 80, 60, 8).fill()",
  arc: "arc(0, 0, 32, 0, 6.2832, True).fill()",
  move_to: "move_to(-50, 0).line_to(50, 0).stroke()",
  line_to: "line_to(50, 0).stroke()",
  text: 'text("hello")',
  save: "save()",
  restore: "restore()",
  translate: "translate(0, 0)",
  scale: "scale(1.0, 1.0)",
  rotate: "rotate(0.25)",
  begin_path: "begin_path()",
  close_path: "close_path()",
  fill: "fill()",
  stroke: "stroke()",
};

const PARAMETER_DEFAULT = {
  x: "0", y: "0", dx: "20", dy: "20", w: "60", h: "40", radius: "20",
  r: "1.0", g: "0.45", b: "0.15", a: "1.0", v: "0.8",
  from: "0", to: "6.2832", clockwise: "True", radians: "0.25",
  sx: "1.0", sy: "1.0", s: '"hello"', path: '"image.png"',
  pos: "0.5", color: "0xffffff", alpha: "1.0", cycles: "1",
};

function completeCtxCall(member) {
  if (CTX_DEFAULTS[member.label]) return CTX_DEFAULTS[member.label];
  if (member.sig === "") return `${member.label}()`;
  const params = member.sig.replace(/^\(|\)$/g, "").split(",").map((p) => p.trim());
  const values = params.filter(Boolean).map((p) => PARAMETER_DEFAULT[p] || "0");
  return `${member.label}(${values.join(", ")})`;
}

const ctxOptions = [
  ...CTX_MEMBERS.map((m) => ({
    label: m.label,
    type: m.sig === null ? "property" : "method",
    detail: m.sig || (m.sig === "" ? "()" : undefined),
    info: m.doc,
    apply: m.sig === null ? m.label : completeCtxCall(m),
    boost: m.boost || 0,
  })),
  ...CTX_CONSTANTS.map((c) => ({ label: c, type: "constant" })),
];

function callApply(spec) {
  if (spec.sig == null) return spec.label;
  return `${spec.label}(${(spec.defaults || []).join(", ")})`;
}

function memberOptions(specs) {
  return specs.map((spec) => ({
    label: spec.label,
    type: spec.sig == null ? "property" : "method",
    detail: spec.sig || undefined,
    info: spec.doc,
    apply: callApply(spec),
    boost: spec.boost || 0,
  }));
}

const mathOptions = MATH_MEMBERS.map((spec) => ({
  label: spec.label,
  type: spec.sig == null ? "constant" : "function",
  detail: spec.sig || undefined,
  info: spec.doc,
  apply: callApply(spec),
}));

const randomOptions = memberOptions(RANDOM_MEMBERS);
const imuOptions = memberOptions(IMU_MEMBERS);
const eventbusOptions = memberOptions(EVENTBUS_MEMBERS);
const buttonOptions = memberOptions(BUTTON_MEMBERS);
const appOptions = memberOptions(APP_MEMBERS);
const listOptions = memberOptions(LIST_MEMBERS);
const dictOptions = memberOptions(DICT_MEMBERS);
const stringOptions = memberOptions(STRING_MEMBERS);

const BUILTIN_SPECS = [
  {label: "range", sig: "(stop)", defaults: ["10"], doc: "integers from 0 up to stop; useful for repetition"},
  {label: "len", sig: "(value)", defaults: ["[]"], doc: "number of items in a collection"},
  {label: "enumerate", sig: "(items)", defaults: ["[]"], doc: "(index, item) pairs for a loop"},
  {label: "zip", sig: "(a, b)", defaults: ["[]", "[]"], doc: "pairs corresponding items from collections"},
  {label: "min", sig: "(values)", defaults: ["0", "1"], doc: "smallest supplied value"},
  {label: "max", sig: "(values)", defaults: ["0", "1"], doc: "largest supplied value"},
  {label: "abs", sig: "(value)", defaults: ["-1"], doc: "distance from zero; always non-negative"},
  {label: "sum", sig: "(values)", defaults: ["[]"], doc: "add every value in a collection"},
  {label: "round", sig: "(value, digits=0)", defaults: ["1.25", "1"], doc: "round a number to a chosen precision"},
  {label: "sorted", sig: "(values)", defaults: ["[]"], doc: "new list containing values in order"},
  {label: "reversed", sig: "(values)", defaults: ["[]"], doc: "iterate over values from last to first"},
  {label: "int", sig: "(value)", defaults: ["0"], doc: "convert a value to an integer"},
  {label: "float", sig: "(value)", defaults: ["0"], doc: "convert a value to a decimal number"},
  {label: "str", sig: "(value)", defaults: ['""'], doc: "convert a value to text"},
  {label: "list", sig: "(values)", defaults: ["[]"], doc: "make a mutable list"},
  {label: "tuple", sig: "(values)", defaults: ["[]"], doc: "make an immutable tuple"},
  {label: "dict", sig: "()", defaults: [], doc: "make an empty key/value mapping"},
  {label: "set", sig: "(values)", defaults: ["[]"], doc: "make a collection of unique values"},
  {label: "print", sig: "(value)", defaults: ['"hello"'], doc: "show a value in the console"},
  {label: "isinstance", sig: "(value, type)", defaults: ["value", "int"], doc: "whether a value has the given type"},
];

const builtinOptions = BUILTIN_SPECS.map((spec) => ({
  label: spec.label,
  type: "function",
  detail: spec.sig,
  info: spec.doc,
  apply: callApply(spec),
  boost: /^(range|len|enumerate|abs|min|max)$/.test(spec.label) ? 1 : 0,
}));

const keywordOptions = [
  ["if", "run a block only when a condition is true"],
  ["elif", "try another condition when previous choices were false"],
  ["else", "run a block when the preceding condition was false"],
  ["for", "repeat a block for each item"],
  ["while", "repeat a block while a condition stays true"],
  ["def", "give a reusable calculation or action a name"],
  ["class", "define a kind of object with related state and behaviour"],
  ["return", "finish a function and send a value back"],
  ["import", "bring in vocabulary from a module"],
  ["from", "choose a module to import vocabulary from"],
  ["in", "iterate over or test membership in a collection"],
  ["and", "true only when both conditions are true"],
  ["or", "true when either condition is true"],
  ["not", "reverse true and false"],
  ["break", "leave the nearest loop"],
  ["continue", "skip to the next loop item"],
  ["pass", "an intentionally empty block"],
  ["True", "boolean true"],
  ["False", "boolean false"],
  ["None", "the absence of a value"],
].map(([label, info]) => ({
  label,
  type: /^(True|False|None)$/.test(label) ? "constant" : "keyword",
  info,
}));

function sourceWithoutComments(state) {
  // Good enough for symbol discovery: preserve line structure while removing
  // full-line comments, so teaching prose never leaks into suggestions.
  return state.doc.toString().split("\n").map((line) =>
    /^\s*#/.test(line) ? "" : line
  ).join("\n");
}

function documentSymbols(state) {
  const source = sourceWithoutComments(state);
  const options = new Map();
  const add = (option) => {
    if (!option.label || option.label.startsWith("__")) return;
    if (!options.has(option.label)) options.set(option.label, option);
  };

  for (const match of source.matchAll(/^([ \t]*)(?:async[ \t]+)?def[ \t]+([A-Za-z_]\w*)[ \t]*\(([^)]*)\)/gm)) {
    const [, indent, label, raw] = match;
    const params = raw.split(",").map((p) => p.trim().split(/[=:]/)[0].trim())
      .filter((p) => p && p !== "self" && !p.startsWith("*"));
    if (!indent) {
      add({
        label,
        type: "function",
        detail: `(${raw.trim()})`,
        info: "function defined in this program",
        apply: `${label}(${params.join(", ")})`,
        boost: 4,
      });
    }
  }
  for (const match of source.matchAll(/^([ \t]*)class[ \t]+([A-Za-z_]\w*)/gm)) {
    if (!match[1]) {
      add({label: match[2], type: "class", info: "class defined in this program", apply: `${match[2]}()`, boost: 3});
    }
  }
  for (const match of source.matchAll(/^([ \t]*)([A-Za-z_]\w*)[ \t]*=(?!=)/gm)) {
    if (!match[1]) {
      add({
        label: match[2],
        type: /^[A-Z][A-Z0-9_]*$/.test(match[2]) ? "constant" : "variable",
        detail: "defined here",
        boost: 3,
      });
    }
  }
  for (const match of source.matchAll(/^([ \t]*)import[ \t]+([\w.]+)(?:[ \t]+as[ \t]+([A-Za-z_]\w*))?/gm)) {
    if (!match[1]) {
      add({label: match[3] || match[2].split(".").at(-1), type: "namespace", detail: match[2], boost: 3});
    }
  }
  for (const match of source.matchAll(/^([ \t]*)from[ \t]+([\w.]+)[ \t]+import[ \t]+([^\n#]+)/gm)) {
    if (match[1]) continue;
    for (const imported of match[3].split(",")) {
      const bits = imported.trim().split(/\s+as\s+/);
      if (bits[0]) add({label: bits[1] || bits[0], type: /^[A-Z]/.test(bits[0]) ? "class" : "variable", detail: `from ${match[2]}`, boost: 3});
    }
  }
  return [...options.values()];
}

function enclosingScope(node) {
  while (node && node.name !== "FunctionDefinition" && node.name !== "ClassDefinition") {
    node = node.parent;
  }
  return node;
}

function sameSyntaxNode(left, right) {
  return Boolean(left && right && left.name === right.name && left.from === right.from && left.to === right.to);
}

function functionScopeIsActive(scope, cursorNode) {
  for (let node = cursorNode; node; node = node.parent) {
    if (sameSyntaxNode(scope, node)) return true;
  }
  return false;
}

function sourceWithoutNestedScopes(state, scope, to) {
  const source = state.sliceDoc(scope.from, to);
  const nested = [];
  syntaxTree(state).iterate({
    from: scope.from,
    to,
    enter(ref) {
      if (
        (ref.name === "FunctionDefinition" || ref.name === "ClassDefinition") &&
        ref.from > scope.from &&
        !sameSyntaxNode(scope, ref.node)
      ) {
        nested.push({from: ref.from - scope.from, to: Math.min(ref.to, to) - scope.from});
        return false;
      }
    },
  });

  let visible = "";
  let offset = 0;
  for (const range of nested) {
    visible += source.slice(offset, range.from);
    visible += source.slice(range.from, range.to).replace(/[^\n]/g, " ");
    offset = range.to;
  }
  return visible + source.slice(offset);
}

function localSymbols(state, pos) {
  let node = enclosingScope(syntaxTree(state).resolveInner(pos, -1));
  if (node?.name !== "FunctionDefinition") node = null;
  if (!node) return [];

  const source = sourceWithoutNestedScopes(state, node, Math.min(pos, node.to));
  const header = /^(?:async[ \t]+)?def[ \t]+[A-Za-z_]\w*[ \t]*\(([^)]*)\)/.exec(source);
  if (!header) return [];
  const options = new Map();
  const add = (label, detail) => {
    label = label.trim();
    if (!/^[A-Za-z_]\w*$/.test(label) || label.startsWith("__")) return;
    if (!options.has(label)) {
      options.set(label, {label, type: "variable", detail, boost: 3});
    }
  };
  for (const raw of header[1].split(",")) {
    const label = raw.trim().replace(/^\*\*?/, "").split(/[=:]/)[0].trim();
    add(label, "function input");
  }
  for (const match of source.matchAll(/^[ \t]+([A-Za-z_]\w*)[ \t]*=(?!=)/gm)) {
    add(match[1], "local value");
  }
  for (const match of source.matchAll(/\bfor[ \t]+\(?([A-Za-z_][A-Za-z0-9_, \t]*)\)?[ \t]+in\b/g)) {
    for (const label of match[1].split(",")) add(label, "loop value");
  }
  return [...options.values()];
}

function selfOptions(state) {
  const options = new Map(appOptions.map((option) => [option.label, option]));
  const source = sourceWithoutComments(state);
  for (const match of source.matchAll(/\bself\.([A-Za-z_]\w*)/g)) {
    const label = match[1];
    if (!options.has(label) && !label.startsWith("__")) {
      options.set(label, {
        label,
        type: "property",
        detail: "app state",
        info: "state stored on this running app; its sampled value appears beside executed code",
        boost: 3,
      });
    }
  }
  for (const match of source.matchAll(/^[ \t]+(?:async[ \t]+)?def[ \t]+([A-Za-z_]\w*)[ \t]*\(([^)]*)\)/gm)) {
    const [, label, raw] = match;
    if (label.startsWith("__")) continue;
    const params = raw.split(",").map((p) => p.trim().split(/[=:]/)[0].trim())
      .filter((p) => p && p !== "self" && !p.startsWith("*"));
    options.set(label, {
      label,
      type: "method",
      detail: `(${raw.trim()})`,
      info: "method defined by this app",
      apply: `${label}(${params.join(", ")})`,
      boost: 4,
    });
  }
  return [...options.values()];
}

function moduleAliases(state, pos) {
  const cursorNode = syntaxTree(state).resolveInner(pos, -1);
  const aliases = new Map();
  syntaxTree(state).iterate({
    to: pos,
    enter(ref) {
      if (ref.name !== "ImportStatement") return;
      const match = /^import[ \t]+(math|random|imu)(?:[ \t]+as[ \t]+([A-Za-z_]\w*))?/.exec(
        state.sliceDoc(ref.from, Math.min(ref.to, pos)),
      );
      if (!match) return;

      const scope = enclosingScope(ref.node.parent);
      if (scope && (scope.name !== "FunctionDefinition" || !functionScopeIsActive(scope, cursorNode))) {
        return;
      }
      aliases.set(match[2] || match[1], match[1]);
    },
  });
  return aliases;
}

function inferredMemberOptions(state, target, pos) {
  const aliases = moduleAliases(state, pos);
  if (aliases.get(target) === "math") return mathOptions;
  if (aliases.get(target) === "random") return randomOptions;
  if (aliases.get(target) === "imu") return imuOptions;
  const source = sourceWithoutComments(state);
  if (target === "eventbus" && /from[ \t]+system\.eventbus[ \t]+import[^\n#]*\beventbus\b/.test(source)) {
    return eventbusOptions;
  }
  if (target === "self") return selfOptions(state);
  const hasTildagon = /from[ \t]+tildagonos[ \t]+import[^\n#]*\btildagonos\b/.test(source);
  if (target === "tildagonos.leds" && hasTildagon) {
    return [{label: "write", type: "method", detail: "()", apply: "write()", info: "push buffered colours to the 12-LED ring"}];
  }
  if (target === "tildagonos" && hasTildagon) {
    return [{label: "leds", type: "property", info: "ring LEDs; use indices 1..12 and RGB channels 0..255", boost: 3}];
  }

  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (target === "self.button_states" || new RegExp(`(?:self\\.)?${escaped}\\s*=\\s*Buttons\\s*\\(`).test(source)) {
    return buttonOptions;
  }
  if (new RegExp(`(?:self\\.)?${escaped}\\s*=\\s*\\[`).test(source)) return listOptions;
  if (new RegExp(`(?:self\\.)?${escaped}\\s*=\\s*\\{`).test(source)) return dictOptions;
  if (new RegExp(`(?:self\\.)?${escaped}\\s*=\\s*["']`).test(source)) return stringOptions;
  if (new RegExp(`${escaped}\\s*=\\s*self\\.button_states`).test(source)) return buttonOptions;
  return null;
}

export function badgeCompletions(context) {
  const line = context.state.doc.lineAt(context.pos);
  const before = context.state.sliceDoc(line.from, context.pos);
  const word = /\w*$/.exec(before)[0];
  const from = context.pos - word.length;
  if (!word && !context.explicit && !/[.["']$/.test(before)) return null;

  const complete = (options) => ({from, options, validFor: /^\w*$/});
  const syntax = syntaxTree(context.state).resolveInner(Math.max(0, context.pos - 1), -1);
  const inComment = syntax?.name === "Comment";
  const inString = Boolean(syntax && /String/.test(syntax.name));
  if (inComment) return null;

  // ctx.<member>, including chained calls (drawing methods return self):
  // ctx.rgb(1, 0, 0).arc(0, 0, 40, 0, TAU, True).<cursor>
  if (!inString && (
    /(?:^|[^.\w])ctx\s*\.\s*\w*$/.test(before) ||
    /(?:^|[^.\w])ctx\b[^;#]*\)\s*\.\s*\w*$/.test(before)
  )) {
    return complete(ctxOptions);
  }

  // BUTTON_TYPES["<name>"] — complete the key and close the bracket.
  const bt = /BUTTON_TYPES\s*\[\s*(["']?)(\w*)$/.exec(before);
  if (bt) {
    const symbolAt = line.from + bt.index;
    let symbolNode = syntaxTree(context.state).resolveInner(symbolAt + 1, 1);
    let symbolIsCode = true;
    while (symbolNode) {
      if (/(?:String|Comment)/.test(symbolNode.name)) {
        symbolIsCode = false;
        break;
      }
      symbolNode = symbolNode.parent;
    }
    if (!symbolIsCode) return null;
    const quote = bt[1];
    return {
      from,
      options: BUTTON_NAMES.map((n) => ({
        label: n,
        type: "constant",
        apply: quote ? `${n}${quote}]` : `"${n}"]`,
      })),
      validFor: /^\w*$/,
    };
  }

  // Do not suggest program vocabulary inside prose or ordinary strings.
  if (inString) return null;

  const importedFrom = /^\s*from\s+([\w.]+)\s+import\s+\w*$/.exec(before);
  if (importedFrom) {
    const exports = {
      "events.input": ["Buttons", "BUTTON_TYPES", "ButtonDownEvent", "ButtonUpEvent"],
      "system.eventbus": ["eventbus"],
      "system.scheduler.events": ["RequestForegroundPushEvent", "RequestForegroundPopEvent"],
      "system.patterndisplay.events": ["PatternDisable", "PatternEnable"],
      "tildagonos": ["tildagonos"],
    }[importedFrom[1]] || [];
    return complete(exports.map((label) => ({
      label,
      type: /^[A-Z]/.test(label) ? "class" : "variable",
      detail: `from ${importedFrom[1]}`,
    })));
  }

  if (/^\s*(?:import|from)\s+[\w.]*$/.test(before)) {
    return complete([
      ["math", "wave, geometry, and numeric functions"],
      ["random", "random values and choices"],
      ["imu", "accelerometer and gyroscope"],
      ["app", "badge application base class"],
      ["events.input", "badge buttons and input events"],
      ["system.eventbus", "badge event delivery"],
      ["system.scheduler.events", "foreground app events"],
      ["system.patterndisplay.events", "LED pattern ownership events"],
      ["tildagonos", "LED ring and badge hardware"],
    ].map(([label, info]) => ({label, type: "namespace", info})));
  }

  const member = /([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\.\w*$/.exec(before);
  if (member) {
    const options = inferredMemberOptions(context.state, member[1], context.pos);
    if (options) return complete(options);
  }

  if (!word && !context.explicit) return null;
  const byLabel = new Map();
  for (const option of [
    ...localSymbols(context.state, context.pos),
    ...documentSymbols(context.state),
    ...builtinOptions,
    ...keywordOptions,
  ]) {
    if (!byLabel.has(option.label)) byLabel.set(option.label, option);
  }
  return complete([...byLabel.values()]);
}

const badgeAutocomplete = pythonLanguage.data.of({ autocomplete: badgeCompletions });

// ---------------------------------------------------------------------------
// 1f. Meaning in context: parameter labels, vocabulary, and live data
// ---------------------------------------------------------------------------

const CTX_BY_NAME = new Map(CTX_MEMBERS.map((member) => [member.label, member]));

const PARAMETER_HELP = {
  x: "horizontal screen coordinate; 0 is the centre, -120..120 spans the display",
  y: "vertical screen coordinate; 0 is the centre, -120..120 spans the display",
  w: "width in screen pixels",
  h: "height in screen pixels",
  radius: "radius in screen pixels",
  r: "red channel, from 0 to 1",
  g: "green channel, from 0 to 1",
  b: "blue channel, from 0 to 1",
  a: "opacity, from 0 transparent to 1 opaque",
  v: "value",
  s: "text to draw",
  radians: "rotation in radians; 6.2832 is one full turn",
  from: "starting angle in radians",
  to: "ending angle in radians",
  clockwise: "True draws clockwise; False draws anticlockwise",
  sx: "horizontal scale; 1 keeps the original size",
  sy: "vertical scale; 1 keeps the original size, -1 mirrors it",
  dx: "horizontal distance from the current point, in pixels",
  dy: "vertical distance from the current point, in pixels",
  pos: "position along the gradient, from 0 to 1",
  color: "gradient colour",
  alpha: "opacity, from 0 transparent to 1 opaque",
};

function memberParameters(member) {
  if (!member || member.sig == null) return [];
  return member.sig
    .replace(/^\(|\)$/g, "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function argumentIndex(text) {
  let index = 0;
  let depth = 0;
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quote) {
      if (char === "\\") i++;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
    } else if ("([{ ".includes(char) && char !== " ") {
      depth++;
    } else if (")] }".includes(char) && char !== " ") {
      depth = Math.max(0, depth - 1);
    } else if (char === "," && depth === 0) {
      index++;
    }
  }
  return index;
}

function callArgumentAt(state, pos) {
  // Right bias resolves a token that starts at `pos`; left bias would select
  // the preceding comma for every argument after the first.
  const valueNode = syntaxTree(state).resolveInner(pos, 1);
  let node = valueNode;
  while (node && node.name !== "ArgList") node = node.parent;
  if (!node || !node.parent || node.parent.name !== "CallExpression") return null;
  // Only the argument itself is a labelled knob. A nested literal such as the
  // index in BG[0] is implementation structure, not ctx.rgb's red value.
  let container = valueNode.parent;
  if (container?.name === "UnaryExpression") container = container.parent;
  if (container !== node) return null;
  const callee = state.sliceDoc(node.parent.from, node.from).trim();
  if (!/(?:^|\W)ctx\b/.test(callee)) return null;
  const match = /\.([A-Za-z_]\w*)\s*$/.exec(callee);
  if (!match) return null;
  const member = CTX_BY_NAME.get(match[1]);
  if (!member) return null;
  const params = memberParameters(member);
  const index = argumentIndex(state.sliceDoc(node.from + 1, Math.max(node.from + 1, pos)));
  const parameter = params[index] || `argument ${index + 1}`;
  return {
    member,
    index,
    parameter,
    description: PARAMETER_HELP[parameter] || member.doc,
  };
}

function argumentStarts(state, argList) {
  const text = state.sliceDoc(argList.from + 1, Math.max(argList.from + 1, argList.to - 1));
  const starts = [];
  let start = 0;
  let depth = 0;
  let quote = null;
  const push = (end) => {
    while (start < end && /\s/.test(text[start])) start++;
    if (start < end) starts.push(argList.from + 1 + start);
    start = end + 1;
  };
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quote) {
      if (char === "\\") i++;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    else if ("([{".includes(char)) depth++;
    else if (")]}".includes(char)) depth = Math.max(0, depth - 1);
    else if (char === "," && depth === 0) push(i);
  }
  push(text.length);
  return starts;
}

class ArgumentHintWidget extends WidgetType {
  constructor(label) {
    super();
    this.label = label;
  }
  eq(other) {
    return other.label === this.label;
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = "cm-arg-hint";
    el.textContent = `${this.label}:`;
    el.setAttribute("aria-hidden", "true");
    return el;
  }
  ignoreEvent() {
    return true;
  }
}

const argumentHintPlugin = ViewPlugin.fromClass(
  class {
    constructor(view) {
      this.decorations = this.compute(view);
    }
    update(update) {
      if (update.docChanged || update.viewportChanged) {
        this.decorations = this.compute(update.view);
      }
    }
    compute(view) {
      const widgets = [];
      for (const {from, to} of view.visibleRanges) {
        syntaxTree(view.state).iterate({
          from,
          to,
          enter: (ref) => {
            if (ref.name !== "ArgList") return;
            const call = ref.node.parent;
            if (!call || call.name !== "CallExpression") return;
            const callee = view.state.sliceDoc(call.from, ref.from).trim();
            if (!/(?:^|\W)ctx\b/.test(callee)) return;
            const match = /\.([A-Za-z_]\w*)\s*$/.exec(callee);
            const member = match ? CTX_BY_NAME.get(match[1]) : null;
            const params = memberParameters(member);
            if (!params.length) return;
            const starts = argumentStarts(view.state, ref.node);
            for (let i = 0; i < Math.min(starts.length, params.length); i++) {
              const rest = view.state.sliceDoc(starts[i], Math.min(ref.to, starts[i] + 40));
              if (new RegExp(`^${params[i]}\\s*=`).test(rest)) continue;
              widgets.push(
                Decoration.widget({widget: new ArgumentHintWidget(params[i]), side: -1}).range(starts[i])
              );
            }
          },
        });
      }
      return Decoration.set(widgets, true);
    }
  },
  {decorations: (plugin) => plugin.decorations}
);

const setRuntimeEffect = StateEffect.define();
const runtimeByView = new WeakMap();

function displayValue(value) {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return String(value);
    const abs = Math.abs(value);
    if (abs !== 0 && (abs >= 10000 || abs < 0.001)) return value.toExponential(2);
    return String(Math.round(value * 1000) / 1000);
  }
  if (typeof value === "string") return value.length > 22 ? `${value.slice(0, 19)}...` : value;
  if (Array.isArray(value)) return `[${value.map(displayValue).join(", ")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value).slice(0, 3).map(([k, v]) => `${k}: ${displayValue(v)}`).join(", ")}}`;
  }
  return String(value);
}

function historyText(values) {
  const shown = (Array.isArray(values) ? values : [values]).map(displayValue);
  if (shown.length <= 1) return shown[0] ?? "";
  if (shown.length <= 4) return shown.join(" -> ");
  return `${shown[0]} -> ${shown[1]} -> ... -> ${shown.at(-1)}`;
}

class RuntimeWidget extends WidgetType {
  constructor(count, values) {
    super();
    this.count = count;
    this.values = values;
    this.key = JSON.stringify([count, values]);
  }
  eq(other) {
    return this.key === other.key;
  }
  toDOM() {
    const wrap = document.createElement("span");
    wrap.className = "cm-runtime-values";
    if (this.count > 1) {
      const count = document.createElement("span");
      count.className = "cm-run-count";
      count.textContent = `${this.count}x`;
      count.title = `this line ran ${this.count} times in the sampled frame`;
      wrap.appendChild(count);
    }
    for (const [name, values] of this.values) {
      const chip = document.createElement("span");
      chip.className = "cm-runtime-value";
      chip.textContent = `${name} ${historyText(values)}`;
      chip.title = `${name}: ${(Array.isArray(values) ? values : [values]).map(displayValue).join(" -> ")}`;
      wrap.appendChild(chip);
    }
    return wrap;
  }
  ignoreEvent() {
    return true;
  }
}

function lineValues(state, line, info, sample) {
  const histories = info?.history || {};
  const latest = info?.locals || {};
  const entries = [];
  const identifiers = new Set(line.text.match(/[A-Za-z_]\w*/g) || []);
  const names = new Set([...Object.keys(histories), ...Object.keys(latest)]);
  for (const name of names) {
    if (/^(self|ctx|delta|event|b)$/.test(name)) continue;
    if (!identifiers.has(name)) continue;
    const values = histories[name]?.length ? histories[name] : [latest[name]];
    entries.push([name, values]);
  }

  const source = line.text;
  const stateNames = [...source.matchAll(/self\.([A-Za-z_]\w*)/g)].map((m) => m[1]);
  for (const name of stateNames) {
    if (!(name in (sample?.state || {})) || entries.some(([n]) => n === name)) continue;
    entries.push([`self.${name}`, [sample.state[name]]]);
  }

  // Changing values carry more information than plumbing that stays constant.
  entries.sort((a, b) => Number(new Set(b[1].map(displayValue)).size > 1) - Number(new Set(a[1].map(displayValue)).size > 1));
  return entries.slice(0, 4);
}

function buildRuntimeDecorations(state, sample) {
  if (!sample?.lines) return Decoration.none;
  const ranges = [];
  for (const [lineNoText, info] of Object.entries(sample.lines)) {
    const lineNo = Number(lineNoText);
    if (!Number.isInteger(lineNo) || lineNo < 1 || lineNo > state.doc.lines) continue;
    const line = state.doc.line(lineNo);
    const count = Math.max(1, Number(info?.count) || 1);
    const heat = Math.min(1, 0.18 + Math.log2(count + 1) / 8).toFixed(2);
    ranges.push(
      Decoration.line({attributes: {class: "cm-runtime-line", style: `--run-heat:${heat}`}}).range(line.from)
    );
    const values = lineValues(state, line, info, sample);
    if (values.length || count > 1) {
      ranges.push(
        Decoration.widget({widget: new RuntimeWidget(count, values), side: 1}).range(line.to)
      );
    }
  }
  return Decoration.set(ranges, true);
}

const runtimeField = StateField.define({
  create: () => Decoration.none,
  update(decorations, transaction) {
    if (transaction.docChanged) decorations = Decoration.none;
    else decorations = decorations.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (effect.is(setRuntimeEffect)) {
        decorations = buildRuntimeDecorations(transaction.state, effect.value);
      }
    }
    return decorations;
  },
  provide: (field) => EditorView.decorations.from(field),
});

const KEYWORD_HELP = {
  def: ["define a function", "Give a reusable calculation or action a name."],
  class: ["define a kind of object", "Keep related state and behaviour together."],
  for: ["repeat for each value", "The indented block runs once for every item produced after 'in'."],
  while: ["repeat while true", "The indented block keeps running while its condition remains true."],
  if: ["choose when to run", "The indented block runs only when its condition is true."],
  elif: ["try another condition", "This condition is checked only when the earlier choices were false."],
  else: ["otherwise", "This block runs when the preceding condition did not."],
  return: ["send a value back", "Finish this function call and give its result to the caller."],
  import: ["bring in vocabulary", "Make names from another module available here."],
  from: ["choose a module", "Name the module whose vocabulary is being imported."],
};

function tooltipDom(eyebrow, title, body, detail = null) {
  const dom = document.createElement("div");
  dom.className = "cm-meaning";
  if (eyebrow) {
    const small = document.createElement("div");
    small.className = "cm-meaning-kind";
    small.textContent = eyebrow;
    dom.appendChild(small);
  }
  const heading = document.createElement("div");
  heading.className = "cm-meaning-title";
  heading.textContent = title;
  dom.appendChild(heading);
  if (body) {
    const text = document.createElement("div");
    text.className = "cm-meaning-body";
    text.textContent = body;
    dom.appendChild(text);
  }
  if (detail) {
    const extra = document.createElement("div");
    extra.className = "cm-meaning-detail";
    extra.textContent = detail;
    dom.appendChild(extra);
  }
  return dom;
}

function tooltipAt(view, pos) {
  const state = view.state;
  const node = syntaxTree(state).resolveInner(pos, -1);
  if (!node || node.from === node.to) return null;
  const word = state.sliceDoc(node.from, node.to);
  let content = null;

  const number = numberTokenAt(state, pos);
  if (number) {
    const meaning = numberMeaning(state, number);
    if (!meaning) return null;
    const label = meaning.name || meaning.call?.parameter || "number";
    const range = meaning.range ? `range ${displayValue(meaning.range.min)} to ${displayValue(meaning.range.max)}` : null;
    content = tooltipDom(
      meaning.call ? `ctx.${meaning.call.member.label} parameter` : "adjustable value",
      `${label} = ${number.text}`,
      meaning.role,
      range
    );
    return {pos: number.from, end: number.to, above: true, create: () => ({dom: content})};
  }

  const line = state.doc.lineAt(pos);
  const sample = runtimeByView.get(view);
  const lineInfo = sample?.lines?.[line.number] || sample?.lines?.[String(line.number)];
  const beforeWord = state.sliceDoc(Math.max(line.from, node.from - 80), node.from);
  const isSelfState = beforeWord.endsWith("self.") && sample?.state && word in sample.state;
  const history = lineInfo?.history?.[word];
  const latest = lineInfo?.locals?.[word];
  if (isSelfState || history || latest !== undefined) {
    const values = isSelfState ? [sample.state[word]] : history?.length ? history : [latest];
    content = tooltipDom(
      isSelfState ? "app state" : "value on this line",
      `${isSelfState ? "self." : ""}${word} = ${displayValue(values.at(-1))}`,
      values.length > 1 ? "Values observed while this line repeated." : "Latest sampled value.",
      values.length > 1 ? values.map(displayValue).join(" -> ") : null
    );
  }

  if (!content && CTX_BY_NAME.has(word) && /(?:^|\W)ctx(?:\.[\w() ,.-]+)?\.$/.test(beforeWord)) {
    const member = CTX_BY_NAME.get(word);
    content = tooltipDom(
      member.sig == null ? "drawing state" : "drawing operation",
      `ctx.${word}${member.sig == null ? "" : member.sig}`,
      member.doc
    );
  }

  if (!content && KEYWORD_HELP[word]) {
    content = tooltipDom("Python", KEYWORD_HELP[word][0], KEYWORD_HELP[word][1]);
  }
  if (!content) return null;
  return {pos: node.from, end: node.to, above: true, create: () => ({dom: content})};
}

const contextualHelp = hoverTooltip(tooltipAt, {hoverTime: 250});

const meaningTheme = EditorView.baseTheme({
  ".cm-arg-hint": {
    color: "#687079",
    fontSize: "0.78em",
    fontStyle: "italic",
    marginRight: "0.32em",
    userSelect: "none",
  },
  ".cm-runtime-line": {
    background: "linear-gradient(90deg, rgba(46, 173, 217, calc(var(--run-heat) * 0.12)), transparent 70%)",
    boxShadow: "inset 2px 0 rgba(46, 173, 217, var(--run-heat))",
  },
  ".cm-runtime-values": {
    display: "inline-flex",
    alignItems: "center",
    gap: "0.34rem",
    marginLeft: "1rem",
    verticalAlign: "baseline",
    userSelect: "none",
  },
  ".cm-runtime-value, .cm-run-count": {
    display: "inline-block",
    color: "#9ccfe0",
    background: "rgba(46, 173, 217, 0.1)",
    border: "1px solid rgba(46, 173, 217, 0.2)",
    borderRadius: "4px",
    padding: "0 0.34rem",
    fontSize: "0.76em",
    lineHeight: "1.55",
    whiteSpace: "nowrap",
  },
  ".cm-run-count": {
    color: "#7d9ba5",
    background: "transparent",
    borderColor: "rgba(46, 173, 217, 0.12)",
  },
  ".cm-tooltip-hover": {
    maxWidth: "min(430px, calc(100vw - 24px))",
    borderRadius: "6px",
    overflow: "hidden",
    boxShadow: "0 8px 28px rgba(0,0,0,0.46)",
  },
  ".cm-meaning": {
    padding: "0.62rem 0.72rem 0.68rem",
    fontFamily: '"IBM Plex Sans", system-ui, sans-serif',
    lineHeight: "1.4",
  },
  ".cm-meaning-kind": {
    color: "#7daebe",
    fontSize: "10px",
    fontWeight: "600",
    textTransform: "uppercase",
    marginBottom: "0.18rem",
  },
  ".cm-meaning-title": {color: "#eef1ea", fontFamily: '"IBM Plex Mono", monospace', fontSize: "12px"},
  ".cm-meaning-body": {color: "#c6c6c1", fontSize: "12px", marginTop: "0.28rem"},
  ".cm-meaning-detail": {color: "#8b9aa0", fontSize: "11px", marginTop: "0.34rem"},
});

export function learningStructure(doc) {
  const text = typeof doc === "string" ? doc : doc.toString();
  const lines = text.split("\n");
  let concept = "";
  const sections = [];
  const seen = new Set();
  const add = (label, line) => {
    const clean = label.replace(/\s+/g, " ").trim();
    if (!clean || seen.has(clean.toLowerCase()) || sections.length >= 8) return;
    seen.add(clean.toLowerCase());
    sections.push({label: clean, line});
  };
  for (let i = 0; i < lines.length; i++) {
    const learn = /^\s*#\s*LEARN\s*(?:(\d+\/\d+)\s*:?)?\s*(?::\s*)?(.*)$/i.exec(lines[i]);
    if (learn && !concept) {
      concept = `${learn[1] ? `${learn[1]} · ` : ""}${learn[2].trim()}`;
    }
    if (/^\s*#\s*HOW IT WORKS\b/i.test(lines[i])) add("idea", i + 1);
    const heading = /^\s*#\s*-{3,}\s*(.*?)\s*-{3,}\s*$/.exec(lines[i]);
    if (heading) add(heading[1], i + 1);
  }
  return {concept, sections};
}

// ---------------------------------------------------------------------------
// 2. Theme — the redesign's code area: #161616, IBM Plex Mono 13.5/1.62,
// 44px right-aligned gutter, and its syntax palette.
// ---------------------------------------------------------------------------

const playgroundTheme = EditorView.theme({
  "&": {
    backgroundColor: "#161616",
    color: "#cdd3c2",
    fontSize: "13.5px",
  },
  ".cm-scroller": {
    fontFamily: '"IBM Plex Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace',
    lineHeight: "1.62",
  },
  ".cm-content": {caretColor: "#aecb3a", padding: "14px 0"},
  ".cm-cursor, .cm-dropCursor": {borderLeftColor: "#aecb3a"},
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
    {backgroundColor: "rgba(174, 203, 58, 0.16)"},
  ".cm-panels": {backgroundColor: "#171717", color: "#e8e8e5"},
  ".cm-gutters": {
    backgroundColor: "#161616",
    color: "#82827c",
    border: "none",
  },
  ".cm-lineNumbers .cm-gutterElement": {minWidth: "44px", padding: "0 14px 0 8px"},
  ".cm-activeLine": {backgroundColor: "rgba(255, 255, 255, 0.03)"},
  ".cm-activeLineGutter": {backgroundColor: "transparent", color: "#b0b0aa"},
  ".cm-matchingBracket, &.cm-focused .cm-matchingBracket": {
    backgroundColor: "rgba(174, 203, 58, 0.15)",
    outline: "none",
  },
  ".cm-selectionMatch": {backgroundColor: "rgba(255, 255, 255, 0.08)"},
  ".cm-foldPlaceholder": {
    backgroundColor: "#232323",
    border: "none",
    color: "#9a9a95",
  },
  ".cm-tooltip": {
    backgroundColor: "#1d1d1d",
    border: "1px solid rgba(255, 255, 255, 0.12)",
    color: "#e8e8e5",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "rgba(174, 203, 58, 0.16)",
    color: "#f2f2ef",
  },
  ".cm-completionMatchedText": {textDecoration: "none", color: "#c5df5e"},
  ".cm-completionDetail": {color: "#7d7d78", fontStyle: "normal", marginLeft: "0.5em"},
  ".cm-completionInfo": {
    backgroundColor: "#1d1d1d",
    border: "1px solid rgba(255, 255, 255, 0.12)",
    color: "#c6c6c1",
  },
}, {dark: true});

const playgroundHighlight = HighlightStyle.define([
  {tag: t.comment, color: "#8c9872"},
  {tag: [t.keyword, t.controlKeyword, t.definitionKeyword, t.moduleKeyword, t.operatorKeyword],
   color: "#c792ea"},
  // Scrubbable numbers get the "tweak me" underline via .cm-scrubbable, which
  // knows to skip colour channels — so plain colour here.
  {tag: t.number, color: "#f78c6c"},
  {tag: [t.bool, t.null, t.atom], color: "#f78c6c"},
  {tag: [t.string, t.special(t.string), t.docString], color: "#c3e88d"},
  {tag: [t.function(t.variableName), t.function(t.propertyName)], color: "#82aaff"},
  {tag: [t.className, t.definition(t.className)], color: "#ffcb6b"},
  {tag: t.operator, color: "#89a6c2"},
  {tag: t.self, color: "#c792ea", fontStyle: "italic"},
  {tag: [t.variableName, t.propertyName], color: "#cdd3c2"},
  {tag: t.invalid, color: "#e07a7a"},
]);

// ---------------------------------------------------------------------------
// 3. Editor construction + live-run plumbing
// ---------------------------------------------------------------------------

export function createEditor({parent, doc, onChange, onStructure, debounceMs = 200}) {
  let timer = null;
  let structureTimer = null;
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        basicSetup,
        python(),
        EditorView.lineWrapping,
        EditorView.contentAttributes.of({
          "aria-label": "MicroPython source code",
          "aria-describedby": "trace-status",
        }),
        badgeAutocomplete,
        // Tab indents (Shift-Tab dedents) instead of moving focus — this is
        // a code editor; Esc then Tab still escapes for keyboard users.
        keymap.of([indentWithTab]),
        playgroundTheme,
        syntaxHighlighting(playgroundHighlight),
        lintGutter(),
        scrubbableNumbers,
        colorSwatches,
        pickGroups,
        boolToggles,
        argumentHintPlugin,
        runtimeField,
        contextualHelp,
        meaningTheme,
        EditorView.updateListener.of((update) => {
          if (!update.docChanged) return;
          runtimeByView.delete(update.view);
          clearTimeout(structureTimer);
          structureTimer = setTimeout(
            () => onStructure?.(learningStructure(update.state.doc)),
            80
          );
          // Direct manipulation (scrub, pick-a-choice, toggle) wants
          // near-immediate feedback; typing gets debounced.
          const isDirect = update.transactions.some(
            (tr) => tr.isUserEvent("input.scrub") || tr.isUserEvent("input.pick"));
          clearTimeout(timer);
          timer = setTimeout(
            () => onChange(update.state.doc.toString()),
            isDirect ? 33 : debounceMs);
        }),
      ],
    }),
  });
  onStructure?.(learningStructure(view.state.doc));
  return view;
}

export function updateRuntimeTrace(view, sample) {
  runtimeByView.set(view, sample);
  view.dispatch({effects: setRuntimeEffect.of(sample)});
}

export function clearRuntimeTrace(view) {
  runtimeByView.delete(view);
  view.dispatch({effects: setRuntimeEffect.of(null)});
}

export function scrollToLine(view, lineNumber) {
  const n = Math.min(Math.max(Number(lineNumber) || 1, 1), view.state.doc.lines);
  const line = view.state.doc.line(n);
  view.dispatch({
    selection: {anchor: line.from},
    effects: EditorView.scrollIntoView(line.from, {y: "start", yMargin: 28}),
  });
  view.focus();
}

// Show a runtime error at a 1-based line number; message stays until cleared.
export function showRuntimeError(view, lineNumber, message) {
  const docLines = view.state.doc.lines;
  const n = Math.min(Math.max(lineNumber, 1), docLines);
  const line = view.state.doc.line(n);
  view.dispatch(setDiagnostics(view.state, [{
    from: line.from,
    to: line.to,
    severity: "error",
    message,
  }]));
}

export function clearRuntimeError(view) {
  view.dispatch(setDiagnostics(view.state, []));
}

// Replace the whole document (demo switching). One transaction, undoable.
export function replaceDoc(view, text) {
  view.dispatch({
    changes: {from: 0, to: view.state.doc.length, insert: text},
    selection: {anchor: 0},
    scrollIntoView: true,
    userEvent: "input.replace",
  });
}
