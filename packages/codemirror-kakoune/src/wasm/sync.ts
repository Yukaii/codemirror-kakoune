// Pure conversions between CodeMirror documents and Kakoune buffers.
//
// A Kakoune buffer always ends with "\n"; a CodeMirror document does not
// have to. The mapping used everywhere is: kakoune text = doc text + "\n".
// Both then have the same number of lines, and Kakoune's (line, UTF-16
// column) coordinates map directly onto CodeMirror line offsets.
//
// Kakoune selections are inclusive (both anchor and cursor characters are
// selected); CodeMirror ranges are half-open, so the end gets one more char.

import { ChangeSet, EditorSelection, type Text } from "@codemirror/state";
import type { KakouneLineChange, KakouneRange, KakouneSelections } from "kakoune-wasm";

function isHighSurrogate(code: number) {
  return code >= 0xd800 && code <= 0xdbff;
}

/** Position just after the character at `pos` ("\n" counts as one). */
export function charAfter(doc: Text, pos: number): number {
  if (pos >= doc.length) return doc.length;
  const code = doc.sliceString(pos, pos + 1).charCodeAt(0);
  return Math.min(doc.length, pos + (isHighSurrogate(code) ? 2 : 1));
}

/** Position of the character just before `pos`. */
export function charBefore(doc: Text, pos: number): number {
  if (pos <= 0) return 0;
  const code = doc.sliceString(pos - 1, pos).charCodeAt(0);
  const isLowSurrogate = code >= 0xdc00 && code <= 0xdfff;
  return pos >= 2 && isLowSurrogate && isHighSurrogate(doc.sliceString(pos - 2, pos - 1).charCodeAt(0)) ? pos - 2 : pos - 1;
}

/** Kakoune (0-based line, UTF-16 column) -> document offset. */
export function toOffset(doc: Text, line: number, col: number): number {
  if (line >= doc.lines) return doc.length;
  const l = doc.line(line + 1);
  // col === l.length addresses the line's "\n" (or the virtual final one).
  return Math.min(l.from + col, l.to);
}

/** Document offset -> Kakoune (0-based line, UTF-16 column). */
export function toCoord(doc: Text, pos: number): [number, number] {
  const line = doc.lineAt(pos);
  return [line.number - 1, pos - line.from];
}

export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

/**
 * The replacement of `before`, at `from`, by `after`, without the text they
 * have in common at the start and the end.
 *
 * That can be ambiguous: a "w" typed before "w" could be the first or the
 * second one. It is what ends at `cursor`, an offset in `after`, if that fits,
 * so that consecutive insertions touch each other (and are one undo step).
 */
function trimChange(from: number, before: string, after: string, cursor = -1): TextChange {
  if (cursor >= 0 && before.endsWith(after.slice(cursor))) {
    const oldEnd = before.length - (after.length - cursor);
    const kept = Math.min(oldEnd, cursor);
    if (before.slice(0, kept) === after.slice(0, kept))
      return { from: from + kept, to: from + oldEnd, insert: after.slice(kept, cursor) };
  }
  const limit = Math.min(before.length, after.length);
  let start = 0;
  while (start < limit && before[start] === after[start]) start++;
  // Not between the halves of a pair: Kakoune addresses whole characters.
  if (start > 0 && isHighSurrogate(before.charCodeAt(start - 1))) start--;
  let end = 0;
  while (end < limit - start && before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
  if (end > 0 && [before, after].some((text) => isHighSurrogate(text.charCodeAt(text.length - end - 1)))) end--;
  return { from: from + start, to: from + before.length - end, insert: after.slice(start, after.length - end) };
}

/** How much of the text has to be the same again for a change to end, but for a small change or a whole word. */
const SAME = 4;
/** How far to look for that, in both texts together. */
const NEAR = 64;
/** Longer changes are found by this much text. */
const FAR = 32;
/** How many steps to spend on all changes of an event; after that, what is left of each is replaced as a whole. */
const MAX_STEPS = 8_000_000;

/**
 * More changes than this in one line are put together: an editor takes seconds
 * for the 100,000 that `~` can make in a line of minified code.
 */
const MAX_IN_LINE = 500;

const splitsPair = (text: string, pos: number) =>
  pos > 0 && pos < text.length && isHighSurrogate(text.charCodeAt(pos - 1)) && (text.charCodeAt(pos) & 0xfc00) === 0xdc00;

const isWordChar = (ch: string | undefined) => ch !== undefined && /[\p{L}\p{N}_]/u.test(ch);
const isWordEdge = (text: string, pos: number) => !isWordChar(text[pos - 1]) || !isWordChar(text[pos]);

/** Whether the same word, short as it is, is at `i` of `a` and `j` of `b`, maybe after a space and the like. */
function sameWord(a: string, i: number, b: string, j: number): boolean {
  if (a[i] !== b[j] || !isWordEdge(a, i) || !isWordEdge(b, j)) return false;
  for (let k = 0, inWord = false; k < SAME; k++) {
    if (inWord && !isWordChar(a[i + k]) && !isWordChar(b[j + k])) return true;
    if (a[i + k] === undefined || a[i + k] !== b[j + k]) return false;
    inWord = isWordChar(a[i + k]);
  }
  return false;
}

/**
 * Splits a replacement of `a` into the parts that differ. Joining lines, say, is
 * reported as one new line for all of them; an edit that someone else makes in
 * that text at the same time would have no place in it.
 */
function splitChange(change: TextChange, a: string, budget: { steps: number }): TextChange[] {
  const b = change.insert;
  if (!a || !b) return [change];
  if (a.length !== b.length) return splitByText(change, a, budget);
  // `~`, `` ` `` and `r` change characters and keep their places.
  const byPlace = splitByPlace(change, a);
  if (a.toLowerCase() === b.toLowerCase()) return byPlace;
  const byText = splitByText(change, a, budget);
  const size = (changes: TextChange[]) => changes.reduce((sum, { from, to, insert }) => sum + to - from + insert.length, 0);
  return size(byText) < size(byPlace) ? byText : byPlace;
}

/** Puts neighbours of `changes` to `a`, which is at `from`, together, in a line that has too many. */
function limitInLines(changes: TextChange[], from: number, a: string): TextChange[] {
  if (changes.length <= MAX_IN_LINE) return changes;
  const limited: TextChange[] = [];
  for (let start = 0, end = 0; start < changes.length; start = end) {
    const lineEnd = a.indexOf("\n", changes[start].from - from);
    while (end < changes.length && (lineEnd < 0 || end === start || changes[end].from - from <= lineEnd)) end++;
    const size = Math.ceil((end - start) / MAX_IN_LINE);
    for (let i = start; i < end; i += size) {
      const parts = changes.slice(i, Math.min(i + size, end));
      const insert = parts.map((part, k) => (k ? a.slice(parts[k - 1].to - from, part.from - from) : "") + part.insert).join("");
      limited.push({ from: parts[0].from, to: parts[parts.length - 1].to, insert });
    }
  }
  return limited;
}

/** The parts of a text of the same length that differ, character by character. */
function splitByPlace({ from, insert: b }: TextChange, a: string): TextChange[] {
  const changes: TextChange[] = [];
  for (let i = 0; i < a.length; ) {
    if (a[i] === b[i]) {
      i++;
      continue;
    }
    let start = i;
    while (i < a.length && a[i] !== b[i]) i++;
    if (splitsPair(a, start) || splitsPair(b, start)) start--;
    if (splitsPair(a, i) || splitsPair(b, i)) i++;
    changes.push({ from: from + start, to: from + i, insert: b.slice(start, i) });
  }
  return changes;
}

/**
 * The parts that differ, where characters may have moved. This goes through both
 * texts once, and does not always find the shortest changes.
 */
function splitByText({ from, insert: b }: TextChange, a: string, budget: { steps: number }): TextChange[] {
  const sameAt = (i: number, j: number, length = SAME) => {
    budget.steps--;
    for (let k = 0; k < length; k++)
      if (a[i + k] !== b[j + k]) return k > 0 && sameWord(a, i, b, j) && !splitsPair(a, i) && !splitsPair(b, j); // both are undefined at the end
    return !splitsPair(a, i) && !splitsPair(b, j);
  };
  const breaks = [a, b].map((text) => Array.from(text.matchAll(/\n/g), ({ index }) => index).reverse());
  /** The next line breaks, if as many follow in both texts. */
  const lineEnds = (i: number, j: number): [number, number] | null => {
    const [nextA, nextB] = [i, j].map((pos, side) => {
      const list = breaks[side];
      while (list.length && list[list.length - 1] < pos) list.pop();
      return list;
    });
    return nextA.length && nextA.length === nextB.length ? [nextA[nextA.length - 1], nextB[nextB.length - 1]] : null;
  };
  const nextSame = (i: number, j: number): [number, number] | null => {
    if (budget.steps <= 0) return null;
    for (let d = 1; d <= NEAR; d++)
      for (let di = Math.max(0, d - (b.length - j)); di <= Math.min(d, a.length - i); di++)
        if (sameAt(i + di, j + d - di, Math.min(d + 1, SAME))) return [i + di, j + d - di];
    const ends = lineEnds(i, j);
    if (ends) return ends;
    budget.steps -= (a.length - i + b.length - j) / 16;
    const removed = j + FAR <= b.length ? a.indexOf(b.slice(j, j + FAR), i) : -1;
    const added = i + FAR <= a.length ? b.indexOf(a.slice(i, i + FAR), j) : -1;
    if (removed >= 0 && (added < 0 || removed - i <= added - j) && sameAt(removed, j)) return [removed, j];
    return added >= 0 && sameAt(i, added) ? [i, added] : null;
  };

  const changes: TextChange[] = [];
  let i = 0, j = 0;
  while (i < a.length || j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (splitsPair(a, i) || splitsPair(b, j)) {
      i--;
      j--;
    }
    const [i2, j2] = nextSame(i, j) ?? [a.length, b.length];
    changes.push({ from: from + i, to: from + i2, insert: b.slice(j, j2) });
    i = i2;
    j = j2;
  }
  return changes;
}

/**
 * Widens an edit that begins or ends between the halves of a surrogate pair of
 * `doc`: Kakoune addresses whole characters.
 */
export function wholeCharacters(doc: Text, { from, to, insert }: TextChange): TextChange {
  const isInPair = (pos: number) =>
    pos > 0 && isHighSurrogate(doc.sliceString(pos - 1, pos).charCodeAt(0)) && (doc.sliceString(pos, pos + 1).charCodeAt(0) & 0xfc00) === 0xdc00;
  if (isInPair(from)) insert = doc.sliceString(--from, from + 1) + insert;
  if (isInPair(to)) insert += doc.sliceString(to, ++to);
  return { from, to, insert };
}

/**
 * Convert Kakoune line changes into CodeMirror change specs on `doc`. Kakoune
 * reports whole lines; only what differs in them is replaced, which keeps other
 * people's cursors, decorations and concurrent edits on those lines in place.
 * `selections` are those after the changes.
 */
export function lineChangesToSpecs(
  doc: Text,
  changes: readonly KakouneLineChange[],
  selections?: KakouneSelections,
): TextChange[] {
  const len = doc.length;
  // Offset of a line start in the Kakoune text (doc + "\n"); one past the
  // last line is the end of that text.
  const lineStart = (line: number) => (line < doc.lines ? doc.line(line + 1).from : len + 1);

  /** The last cursor of each line. */
  const cursors = new Map<number, number>();
  for (const [, , line, col] of selections?.ranges ?? []) cursors.set(line, Math.max(col, cursors.get(line) ?? 0));
  /** Offset of the last cursor in `lines`, whose first one is line `first`; -1 if there is none. */
  const lastCursor = (first: number, lines: string[]) => {
    let offset = -1;
    for (let i = 0, start = 0; i < lines.length; start += lines[i++].length + 1) {
      const col = cursors.get(first + i);
      if (col !== undefined) offset = start + col;
    }
    return offset;
  };

  const budget = { steps: MAX_STEPS };
  let added = 0; // lines, by the changes before this one
  const trim = (from: number, before: string, after: string, cursor: number) => {
    const change = trimChange(from, before, after, cursor);
    const replaced = before.slice(change.from - from, change.to - from);
    return limitInLines(splitChange(change, replaced, budget), change.from, replaced);
  };

  return changes.flatMap(([line, removed, text]) => {
    const lines = text.split("\n").slice(0, -1);
    const cursor = lastCursor(line + added, lines);
    added += lines.length - removed;
    let from = lineStart(line);
    let to = lineStart(line + removed);
    let insert = text;
    if (to <= len) return trim(from, doc.sliceString(from, to), insert, cursor);

    // The change reaches the virtual final "\n" that the doc does not have.
    if (from > len) {
      // Lines appended after the last line: "a" -> "a\nnew".
      return [{ from: len, to: len, insert: insert ? "\n" + insert.slice(0, -1) : "" }];
    }
    to = len;
    if (insert) {
      insert = insert.slice(0, -1); // its final "\n" becomes the virtual one
    } else if (from > 0) {
      from -= 1; // last lines deleted: the previous line loses its "\n"
    }
    return trim(from, doc.sliceString(from, to), insert, cursor);
  });
}

/** The changes that turn each "\r\n" and "\r" that `changes` inserted into a line break; null if there is none. */
export function convertLineBreaks(changes: ChangeSet): ChangeSet | null {
  const breaks: TextChange[] = [];
  changes.iterChanges((_fromA, _toA, fromB, _toB, inserted) => {
    for (const { index, 0: text } of inserted.toString().matchAll(/\r\n?/g))
      breaks.push({ from: fromB + index, to: fromB + index + text.length, insert: "\n" });
  });
  return breaks.length ? ChangeSet.of(breaks, changes.newLength) : null;
}

/** The one change that turns `a` into `b`. */
export function diffTexts(a: Text, b: Text): TextChange {
  return trimChange(0, a.toString(), b.toString());
}

export interface ConvertedSelections {
  selection: EditorSelection;
  /** The selected text, which `selection` leaves out in insert mode. */
  ranges: Array<[from: number, to: number]>;
  /** Offset of each selection's cursor character (Kakoune draws these as block cursors). */
  cursors: number[];
  /** Offset of the character at the other end. */
  anchors: number[];
  mainIndex: number;
}

export interface SelectionOptions {
  /** Kakoune is in insert mode. */
  insert?: boolean;
  /** A selection of one character is a caret before it. */
  caret?: boolean;
  /** Changes of the document that Kakoune does not have yet. */
  then?: ChangeSet | null;
}

/**
 * Kakoune selections -> CodeMirror selection, for a doc already in sync but
 * for `then`.
 *
 * In insert mode CodeMirror gets a caret where Kakoune inserts, before the
 * cursor character: text from an input method replaces CodeMirror's selection.
 */
export function kakouneToSelection(doc: Text, sels: KakouneSelections, { insert, caret, then }: SelectionOptions = {}): ConvertedSelections {
  const cursors: number[] = [];
  const anchors: number[] = [];
  // What someone else inserts at the cursor goes after a caret, and before a character.
  const map = (pos: number) => (then ? then.mapPos(pos, insert ? -1 : 1) : pos);
  const ranges = sels.ranges.map(([al, ac, cl, cc]) => {
    const anchor = toOffset(doc, al, ac);
    const cursor = toOffset(doc, cl, cc);
    cursors.push(map(cursor));
    anchors.push(map(anchor));
    return cursor >= anchor
      ? EditorSelection.range(map(anchor), map(charAfter(doc, cursor)))
      : EditorSelection.range(map(charAfter(doc, anchor)), map(cursor));
  });
  const mainIndex = Math.min(sels.main, ranges.length - 1);
  return {
    selection: EditorSelection.create(
      ranges.map((range, i) => (insert || (caret && anchors[i] === cursors[i]) ? EditorSelection.cursor(cursors[i]) : range)),
      mainIndex,
    ),
    ranges: ranges.map((r) => [r.from, r.to]),
    cursors,
    anchors,
    mainIndex,
  };
}

/** CodeMirror selection -> Kakoune inclusive ranges. An empty range selects the char after it. */
export function selectionToKakoune(doc: Text, selection: EditorSelection): KakouneRange[] {
  return selection.ranges.map((r) => {
    let anchor = r.anchor;
    let cursor = r.head;
    if (r.head > r.anchor) cursor = charBefore(doc, r.head);
    else if (r.head < r.anchor) anchor = charBefore(doc, r.anchor);
    return [...toCoord(doc, anchor), ...toCoord(doc, cursor)] as KakouneRange;
  });
}

/** Characters that Kakoune may not hold: NUL, half of a surrogate pair, and what stands for these. */
const unusual = /[\0\p{Cs}\ufdd0-\ufdef\ufffd]/gu;

/** Whether `kakoune` is `doc`, but for characters that are U+FFFD in Kakoune because there are too many different ones. */
export function isSameText(kakoune: string, doc: string): boolean {
  return kakoune === doc ||
    (kakoune.length === doc.length && kakoune.replace(unusual, "\ufffd") === doc.replace(unusual, "\ufffd"));
}
