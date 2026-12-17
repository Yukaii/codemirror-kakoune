// Pure conversions between CodeMirror documents and Kakoune buffers.
//
// A Kakoune buffer always ends with "\n"; a CodeMirror document does not
// have to. The mapping used everywhere is: kakoune text = doc text + "\n".
// Both then have the same number of lines, and Kakoune's (line, UTF-16
// column) coordinates map directly onto CodeMirror line offsets.
//
// Kakoune selections are inclusive (both anchor and cursor characters are
// selected); CodeMirror ranges are half-open, so the end gets one more char.

import { EditorSelection, type ChangeSpec, type Text } from "@codemirror/state";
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

/** Convert Kakoune line changes into CodeMirror change specs on `doc`. */
export function lineChangesToSpecs(doc: Text, changes: readonly KakouneLineChange[]): ChangeSpec[] {
  const len = doc.length;
  // Offset of a line start in the Kakoune text (doc + "\n"); one past the
  // last line is the end of that text.
  const lineStart = (line: number) => (line < doc.lines ? doc.line(line + 1).from : len + 1);

  return changes.map(([line, removed, text]) => {
    let from = lineStart(line);
    let to = lineStart(line + removed);
    let insert = text;
    if (to <= len) return { from, to, insert };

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
    return { from, to, insert };
  });
}

export interface ConvertedSelections {
  selection: EditorSelection;
  /** Offset of each selection's cursor character (Kakoune draws these as block cursors). */
  cursors: number[];
  mainIndex: number;
}

/** Kakoune selections -> CodeMirror selection, for a doc already in sync. */
export function kakouneToSelection(doc: Text, sels: KakouneSelections): ConvertedSelections {
  const cursors: number[] = [];
  const ranges = sels.ranges.map(([al, ac, cl, cc]) => {
    const anchor = toOffset(doc, al, ac);
    const cursor = toOffset(doc, cl, cc);
    cursors.push(cursor);
    return cursor >= anchor
      ? EditorSelection.range(anchor, charAfter(doc, cursor))
      : EditorSelection.range(charAfter(doc, anchor), cursor);
  });
  const mainIndex = Math.min(sels.main, ranges.length - 1);
  return { selection: EditorSelection.create(ranges, mainIndex), cursors, mainIndex };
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
