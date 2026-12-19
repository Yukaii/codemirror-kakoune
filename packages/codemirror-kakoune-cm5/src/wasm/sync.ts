// Pure conversions between CodeMirror 5 documents and Kakoune buffers.
//
// A Kakoune buffer always ends with "\n"; a CodeMirror 5 document does not
// have to. The mapping used everywhere is: kakoune text = doc text + "\n".
// Both then have the same number of lines, and CodeMirror 5's { line, ch }
// coordinates are already 0-based line and UTF-16 code-unit columns, matching
// Kakoune's wasm bridge directly.
//
// Kakoune selections are inclusive (both anchor and cursor characters are
// selected); CodeMirror 5 ranges are half-open, so the end gets one more char.

import type { KakouneLineChange, KakouneRange, KakouneSelections } from "kakoune-wasm";

export interface CmPos {
  line: number;
  ch: number;
}

export interface CmRange {
  anchor: CmPos;
  head: CmPos;
}

export interface LineSource {
  lineCount(): number;
  getLine(line: number): string;
}

export interface CmEdit {
  from: CmPos;
  to: CmPos;
  text: string;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export function comparePos(a: CmPos, b: CmPos): number {
  return a.line - b.line || a.ch - b.ch;
}

/** Clamp a (line, UTF-16 column) coordinate to a valid position in `doc`. */
export function clampPos(doc: LineSource, line: number, col: number): CmPos {
  const count = doc.lineCount();
  if (count === 0 || line < 0) return { line: 0, ch: 0 };
  if (line >= count) {
    const last = count - 1;
    return { line: last, ch: doc.getLine(last).length };
  }
  const len = doc.getLine(line).length;
  // col === len addresses the line's "\n" (or the virtual final one).
  return { line, ch: Math.max(0, Math.min(col, len)) };
}

/** Position just after the character at `pos` ("\n" counts as one). */
export function charAfter(doc: LineSource, pos: CmPos): CmPos {
  const count = doc.lineCount();
  if (count === 0) return { line: 0, ch: 0 };
  if (pos.line >= count) {
    const last = count - 1;
    return { line: last, ch: doc.getLine(last).length };
  }
  const text = doc.getLine(pos.line);
  if (pos.ch < text.length) {
    const code = text.charCodeAt(pos.ch);
    const step = isHighSurrogate(code) && pos.ch + 1 < text.length ? 2 : 1;
    return { line: pos.line, ch: Math.min(text.length, pos.ch + step) };
  }
  if (pos.line + 1 < count) {
    return { line: pos.line + 1, ch: 0 };
  }
  return { line: pos.line, ch: text.length };
}

/** Position of the character just before `pos`. */
export function charBefore(doc: LineSource, pos: CmPos): CmPos {
  if (pos.ch > 0) {
    const text = doc.getLine(pos.line);
    const ch = Math.min(pos.ch, text.length);
    if (ch >= 2 && isLowSurrogate(text.charCodeAt(ch - 1)) && isHighSurrogate(text.charCodeAt(ch - 2))) {
      return { line: pos.line, ch: ch - 2 };
    }
    return { line: pos.line, ch: Math.max(0, ch - 1) };
  }
  if (pos.line > 0) {
    const prev = pos.line - 1;
    return { line: prev, ch: doc.getLine(prev).length };
  }
  return { line: 0, ch: 0 };
}

/** Convert a single Kakoune line change into a CM5 `replaceRange` edit on `doc`. */
export function lineChangeToEdit(doc: LineSource, change: KakouneLineChange): CmEdit {
  const [line, removed, rawText] = change;
  const count = doc.lineCount();
  const last = count - 1;
  const endPos: CmPos = { line: last, ch: doc.getLine(last).length };

  if (line + removed < count) {
    return {
      from: { line, ch: 0 },
      to: { line: line + removed, ch: 0 },
      text: rawText,
    };
  }

  // The change reaches the virtual final "\n" that the doc does not have.
  if (line >= count) {
    // Lines appended after the last line: "a" -> "a\nnew".
    return {
      from: endPos,
      to: endPos,
      text: rawText ? "\n" + rawText.slice(0, -1) : "",
    };
  }

  if (rawText) {
    // Its final "\n" becomes the virtual one.
    return { from: { line, ch: 0 }, to: endPos, text: rawText.slice(0, -1) };
  }

  if (line > 0) {
    // Last lines deleted: the previous line loses its "\n".
    const prev = line - 1;
    return { from: { line: prev, ch: doc.getLine(prev).length }, to: endPos, text: "" };
  }

  return { from: { line: 0, ch: 0 }, to: endPos, text: "" };
}

export interface ConvertedSelections {
  ranges: CmRange[];
  /** Position of each selection's cursor character (Kakoune draws these as block cursors). */
  cursors: CmPos[];
  mainIndex: number;
}

/** Kakoune selections -> CodeMirror 5 ranges, for a doc already in sync. */
export function kakouneToSelection(doc: LineSource, sels: KakouneSelections): ConvertedSelections {
  const cursors: CmPos[] = [];
  const ranges: CmRange[] = sels.ranges.map(([al, ac, cl, cc]) => {
    const anchor = clampPos(doc, al, ac);
    const cursor = clampPos(doc, cl, cc);
    cursors.push(cursor);
    return comparePos(cursor, anchor) >= 0
      ? { anchor, head: charAfter(doc, cursor) }
      : { anchor: charAfter(doc, anchor), head: cursor };
  });
  const mainIndex = Math.min(Math.max(0, sels.main), Math.max(0, ranges.length - 1));
  return { ranges, cursors, mainIndex };
}

/** CodeMirror 5 ranges -> Kakoune inclusive ranges. An empty range selects the char after it. */
export function selectionToKakoune(doc: LineSource, ranges: readonly CmRange[]): KakouneRange[] {
  return ranges.map((r) => {
    let anchor = r.anchor;
    let cursor = r.head;
    const cmp = comparePos(r.head, r.anchor);
    if (cmp > 0) cursor = charBefore(doc, r.head);
    else if (cmp < 0) anchor = charBefore(doc, r.anchor);
    return [anchor.line, anchor.ch, cursor.line, cursor.ch] as KakouneRange;
  });
}

export function selectionSignature(ranges: readonly KakouneRange[], main: number): string {
  return `${main}|${ranges.map((r) => r.join(",")).join(";")}`;
}
