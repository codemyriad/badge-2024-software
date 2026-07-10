// source.js — pure helpers shared by the editor library, previews, and flasher.
// Keeping these free of DOM/browser state makes the source transformations
// cheap to test without booting the application.

// A short, stable hash for cache/draft identity. This is deliberately not
// cryptographic: callers only need to notice that text changed.
export function hashText(text) {
  let hash = 5381;
  for (let i = 0; i < text.length; i++) {
    hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  }
  return (hash >>> 0).toString(36);
}

// Walk one line of Python and return the triple-quote state at its end, given
// the state at its start (null, or the active delimiter). This is intentionally
// a small tokenizer: it only needs to distinguish comments from string data.
function closeTripleAt(line, from, delimiter) {
  let i = from;
  while (i < line.length) {
    if (line[i] === "\\") {
      i += 2;
      continue;
    }
    if (line.slice(i, i + 3) === delimiter) return i + 3;
    i++;
  }
  return -1;
}

function scanTriple(line, triple) {
  let i = 0;
  if (triple) {
    const end = closeTripleAt(line, 0, triple);
    if (end < 0) return triple;
    i = end;
  }

  let quote = null;
  while (i < line.length) {
    const char = line[i];
    if (quote) {
      if (char === "\\") i++;
      else if (char === quote) quote = null;
      i++;
      continue;
    }
    if (char === "#") return null;
    if ((char === '"' || char === "'") && line.slice(i, i + 3) === char.repeat(3)) {
      const delimiter = char.repeat(3);
      const end = closeTripleAt(line, i + 3, delimiter);
      if (end < 0) return delimiter;
      i = end;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    i++;
  }
  return null;
}

// Strip full-line comments and collapse blank runs before flashing. A leading
// # inside a triple-quoted string is data and is therefore preserved.
export function slimPython(source) {
  const out = [];
  let blank = false;
  let triple = null;

  for (const line of source.split("\n")) {
    if (triple === null && line.trim().startsWith("#")) continue;
    const wasInString = triple !== null;
    triple = scanTriple(line, triple);
    const stripped = line.trim();
    if (!stripped && !wasInString) {
      if (blank) continue;
      blank = true;
    } else {
      blank = false;
    }
    out.push(line.replace(/\s+$/, ""));
  }

  // Flash exactly one final newline. split("\n") exposes a source's existing
  // terminator as an empty last item, so blindly appending another added a byte
  // to every normally formatted file.
  return out.join("\n").replace(/^\n+/, "").replace(/\n*$/, "\n");
}

export const utf8Length = (text) => new TextEncoder().encode(text).length;

// ~6.5 KB: measured usable littlefs space on the 8 KB hexpansion EEPROM.
export const EEPROM_BUDGET = 6500;
