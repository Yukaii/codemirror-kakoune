import { isEmptyRange, rangeTo, type SelectionRange } from "./types.js";

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Where the character that ends at `pos` starts. */
export function characterStart(doc: string, pos: number): number {
  return Math.max(0, pos - (/[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(doc.slice(Math.max(0, pos - 2), pos)) ? 2 : 1));
}

/** Where the character that starts at `pos` ends. */
export function characterEnd(doc: string, pos: number): number {
  return Math.min(doc.length, pos + (doc.codePointAt(pos)! > 0xFFFF ? 2 : 1));
}

/**
 * Where the character under Kakoune's cursor starts. The head of a forward
 * selection is after that character, the head of an empty or backward one before it.
 */
export function cursorStart(doc: string, range: SelectionRange): number {
  return range.head > range.anchor ? characterStart(doc, range.head) : range.head;
}

/** Where the last selected character starts. */
export function lastCharacter(doc: string, range: SelectionRange): number {
  return isEmptyRange(range) ? range.head : characterStart(doc, rangeTo(range));
}

/** Where the selected text ends. An empty range selects the character after it. */
export function selectedTo(doc: string, range: SelectionRange): number {
  return isEmptyRange(range) ? characterEnd(doc, range.head) : rangeTo(range);
}

/**
 * The range from the character at `anchor` to the one under the cursor at
 * `cursor`. Kakoune selects both, so the later one is included.
 */
export function characterRange(doc: string, anchor: number, cursor: number): SelectionRange {
  return cursor < anchor
    ? { anchor: characterEnd(doc, anchor), head: cursor }
    : { anchor, head: characterEnd(doc, cursor) };
}

/** Moves the cursor of a selection to the character at `cursor` and keeps the character at the other end selected. */
export function extendTo(doc: string, range: SelectionRange, cursor: number): SelectionRange {
  const anchor = range.head < range.anchor ? characterStart(doc, range.anchor) : range.anchor;
  return anchor === cursor ? { anchor, head: cursor } : characterRange(doc, anchor, cursor);
}

export function isWordChar(char: string | undefined): boolean {
  return typeof char === "string" && /[\p{L}\p{N}_]/u.test(char);
}

export function getCharClass(char: string | undefined): "word" | "punctuation" | "whitespace" {
  if (char === undefined) return "whitespace";
  if (/[\s\n\r]/.test(char)) return "whitespace";
  if (isWordChar(char)) return "word";
  return "punctuation";
}

export function isAtWordEnd(doc: string, pos: number): boolean {
  if (pos < 0 || pos >= doc.length) return false;
  const cls = getCharClass(doc[pos]);
  if (cls === "whitespace") return false;
  const nextCls = pos + 1 < doc.length ? getCharClass(doc[pos + 1]) : "whitespace";
  return cls !== nextCls;
}

export function isAtWordStart(doc: string, pos: number): boolean {
  if (pos < 0 || pos >= doc.length) return false;
  const cls = getCharClass(doc[pos]);
  if (cls === "whitespace") return false;
  const prevCls = pos > 0 ? getCharClass(doc[pos - 1]) : "whitespace";
  return cls !== prevCls;
}

/** Where a word motion starts: at the cursor, or after it when a word ends or starts there. */
function wordMotionStart(doc: string, range: SelectionRange): number {
  const cursor = cursorStart(doc, range);
  const next = characterEnd(doc, cursor);
  return getCharClass(doc[cursor]) === getCharClass(doc[next]) ? cursor : next;
}

function skipClass(doc: string, pos: number, cls: ReturnType<typeof getCharClass>): number {
  let end = pos;
  while (end < doc.length && getCharClass(doc[end]) === cls) {
    end += 1;
  }
  return end;
}

export function moveWordForwardRange(doc: string, range: SelectionRange): SelectionRange {
  const anchor = skipClass(doc, wordMotionStart(doc, range), "whitespace");
  const wordEnd = skipClass(doc, anchor, getCharClass(doc[anchor]));
  return { anchor, head: skipClass(doc, wordEnd, "whitespace") };
}

export function moveWordBackwardRange(doc: string, range: SelectionRange): SelectionRange {
  const cursor = cursorStart(doc, range);
  if (cursor === 0) return range;

  let head = cursor;
  while (head > 0 && getCharClass(doc[head - 1]) === "whitespace") {
    head -= 1;
  }
  const cls = getCharClass(doc[head - 1]);
  while (head > 0 && getCharClass(doc[head - 1]) === cls) {
    head -= 1;
  }

  const startsHere = doc[cursor - 1] === "\n" || getCharClass(doc[cursor]) !== getCharClass(doc[cursor - 1]);
  let anchor = startsHere ? cursor : characterEnd(doc, cursor);
  // Line breaks before the cursor are not a part of what is selected.
  while (anchor > head + 1 && doc[anchor - 1] === "\n") {
    anchor -= 1;
  }
  return { anchor, head };
}

export function moveWordEndRange(doc: string, range: SelectionRange): SelectionRange {
  let anchor = wordMotionStart(doc, range);
  while (doc[anchor] === "\n") {
    anchor += 1;
  }
  const wordStart = skipClass(doc, anchor, "whitespace");
  return { anchor, head: skipClass(doc, wordStart, getCharClass(doc[wordStart])) };
}

export function lineColumnPos(doc: string, pos: number, delta: number): number {
  const lines = splitLines(doc);
  let remaining = pos;
  let lineIndex = 0;
  while (lineIndex < lines.length - 1 && remaining > lines[lineIndex].length) {
    remaining -= lines[lineIndex].length + 1;
    lineIndex += 1;
  }
  const column = remaining;
  const nextIndex = clamp(lineIndex + delta, 0, lines.length - 1);
  const nextFrom = lineStart(lines, nextIndex);
  return clamp(nextFrom + column, nextFrom, nextFrom + lines[nextIndex].length);
}

function splitLines(doc: string): string[] {
  return doc.split("\n");
}

function lineStart(lines: string[], index: number): number {
  let from = 0;
  for (let i = 0; i < index; i += 1) {
    from += lines[i].length + 1;
  }
  return from;
}
