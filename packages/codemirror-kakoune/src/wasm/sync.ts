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

  let added = 0; // lines, by the changes before this one
  return changes.map(([line, removed, text]) => {
    const lines = text.split("\n").slice(0, -1);
    const cursor = lastCursor(line + added, lines);
    added += lines.length - removed;
    let from = lineStart(line);
    let to = lineStart(line + removed);
    let insert = text;
    if (to <= len) return trimChange(from, doc.sliceString(from, to), insert, cursor);

    // The change reaches the virtual final "\n" that the doc does not have.
    if (from > len) {
      // Lines appended after the last line: "a" -> "a\nnew".
      return { from: len, to: len, insert: insert ? "\n" + insert.slice(0, -1) : "" };
    }
    to = len;
    if (insert) {
      insert = insert.slice(0, -1); // its final "\n" becomes the virtual one
    } else if (from > 0) {
      from -= 1; // last lines deleted: the previous line loses its "\n"
    }
    return trimChange(from, doc.sliceString(from, to), insert, cursor);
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
  mainIndex: number;
}

/**
 * Kakoune selections -> CodeMirror selection, for a doc already in sync but
 * for `then`, changes that Kakoune does not have yet.
 *
 * In insert mode CodeMirror gets a caret where Kakoune inserts, before the
 * cursor character: text from an input method replaces CodeMirror's selection.
 */
export function kakouneToSelection(doc: Text, sels: KakouneSelections, insert = false, then: ChangeSet | null = null): ConvertedSelections {
  const cursors: number[] = [];
  const map = (pos: number) => (then ? then.mapPos(pos) : pos);
  const ranges = sels.ranges.map(([al, ac, cl, cc]) => {
    const anchor = toOffset(doc, al, ac);
    const cursor = toOffset(doc, cl, cc);
    cursors.push(map(cursor));
    return cursor >= anchor
      ? EditorSelection.range(map(anchor), map(charAfter(doc, cursor)))
      : EditorSelection.range(map(charAfter(doc, anchor)), map(cursor));
  });
  const mainIndex = Math.min(sels.main, ranges.length - 1);
  return {
    selection: EditorSelection.create(insert ? cursors.map((pos) => EditorSelection.cursor(pos)) : ranges, mainIndex),
    ranges: ranges.map((r) => [r.from, r.to]),
    cursors,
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
