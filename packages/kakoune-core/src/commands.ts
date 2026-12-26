import type { EditorHost, LineInfo, SelectionRange } from "./types.js";
import { isEmptyRange, rangeFrom, rangeTo } from "./types.js";
import {
  characterEnd,
  characterRange,
  characterStart,
  clamp,
  cursorStart,
  extendTo,
  lastCharacter,
  moveWordBackwardRange,
  moveWordEndRange,
  moveWordForwardRange,
  selectedTo
} from "./document.js";

export function setMode(editor: EditorHost, mode: "select" | "insert"): boolean {
  editor.setMode(mode);
  return true;
}

/** Reduces each selection to a cursor that `mapper` moves, starting from the character under Kakoune's cursor. */
export function moveSelections(
  editor: EditorHost,
  mapper: (range: SelectionRange) => number,
  count = 1
): boolean {
  const doc = editor.getDoc();
  const ranges = editor.getSelections().map(range => {
    const start = cursorStart(doc, range);
    let current: SelectionRange = { anchor: start, head: start };
    for (let i = 0; i < count; i += 1) {
      const head = mapper(current);
      current = { anchor: head, head };
    }
    return current;
  });
  editor.setSelections(ranges);
  return true;
}

/** Extends each selection to the character that `mapper` moves its cursor to. */
export function extendSelections(
  editor: EditorHost,
  mapper: (range: SelectionRange) => number,
  count = 1
): boolean {
  const doc = editor.getDoc();
  const ranges = editor.getSelections().map(range => {
    let cursor = cursorStart(doc, range);
    for (let i = 0; i < count; i += 1) {
      cursor = mapper({ anchor: cursor, head: cursor });
    }
    return extendTo(doc, range, cursor);
  });
  editor.setSelections(ranges);
  return true;
}

export function selectMapped(
  editor: EditorHost,
  mapper: (range: SelectionRange, doc: string) => SelectionRange,
  count = 1
): boolean {
  const doc = editor.getDoc();
  const ranges = editor.getSelections().map(range => {
    let current = range;
    for (let i = 0; i < count; i += 1) {
      current = mapper(current, doc);
    }
    return current;
  });
  editor.setSelections(ranges);
  return true;
}

/** The character `delta` lines from `pos`, in the same column if that line has it. */
function verticalPos(editor: EditorHost, pos: number, delta: number, to: "column" | "character" | "lineBreak"): number {
  const line = editor.lineAt(pos);
  const next = editor.line(clamp(line.number + delta, 1, editor.getLineCount()));
  if (next.number === line.number) return pos;
  if (to === "lineBreak") return next.to;
  const last = to === "column" ? next.text.length : characterStart(next.text, next.text.length);
  return columnPos(next, Math.min(pos - line.from, last));
}

/** The position at `column`, or the start of the character that is there. */
function columnPos(line: LineInfo, column: number): number {
  const isInsideCharacter = /[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(line.text.slice(Math.max(0, column - 1), column + 1));
  return line.from + column - (isInsideCharacter ? 1 : 0);
}

/** Whether the cursor of `x` was moved to a line before the anchor: from the start of a line back to a line break. */
function isExtendedLine(editor: EditorHost, doc: string, { anchor, head }: SelectionRange): boolean {
  if (head >= anchor || doc[head] !== "\n" || editor.lineAt(head).text === "") return false;
  const first = characterStart(doc, anchor);
  return editor.lineAt(first).from === first;
}

function extendVertically(editor: EditorHost, delta: number): boolean {
  const doc = editor.getDoc();
  // After a final line break there is no line for Kakoune.
  const lastLine = editor.getLineCount() - (doc.endsWith("\n") ? 1 : 0);
  editor.setSelections(editor.getSelections().map(range => {
    const cursor = cursorStart(doc, range);
    const { number } = editor.lineAt(cursor);
    // Whole lines stay whole. Other selections don't take in the line break of a shorter line.
    const isForward = range.head > range.anchor;
    const isLine = isForward ? range.linewise : isExtendedLine(editor, doc, range);
    const lines = Math.min(delta, Math.max(0, lastLine - number));
    const next = extendTo(doc, range, verticalPos(editor, cursor, lines, isLine ? "lineBreak" : "character"));
    return isLine && next.head > next.anchor ? { ...next, linewise: true } : next;
  }));
  return true;
}

/** The last character of a line, or its line break when the cursor is on that already. */
function lineEndCharacter(editor: EditorHost, pos: number): number {
  const line = editor.lineAt(pos);
  return Math.max(pos, line.from + characterStart(line.text, line.text.length));
}

export function moveLeft(editor: EditorHost, count = 1): boolean {
  const doc = editor.getDoc();
  return moveSelections(editor, range => characterStart(doc, range.head), count);
}

export function moveRight(editor: EditorHost, count = 1): boolean {
  const doc = editor.getDoc();
  return moveSelections(editor, range => characterEnd(doc, range.head), count);
}

export function moveDown(editor: EditorHost, count = 1): boolean {
  return moveSelections(editor, range => verticalPos(editor, range.head, count, "column"));
}

export function moveUp(editor: EditorHost, count = 1): boolean {
  return moveSelections(editor, range => verticalPos(editor, range.head, -count, "column"));
}

export function extendLeft(editor: EditorHost, count = 1): boolean {
  const doc = editor.getDoc();
  return extendSelections(editor, range => characterStart(doc, range.head), count);
}

export function extendRight(editor: EditorHost, count = 1): boolean {
  const doc = editor.getDoc();
  return extendSelections(editor, range => characterEnd(doc, range.head), count);
}

export function extendDown(editor: EditorHost, count = 1): boolean {
  return extendVertically(editor, count);
}

export function extendUp(editor: EditorHost, count = 1): boolean {
  return extendVertically(editor, -count);
}

export function selectWordForward(editor: EditorHost, count = 1): boolean {
  return selectMapped(editor, (range, doc) => moveWordForwardRange(doc, range), count);
}

export function selectWordBackward(editor: EditorHost, count = 1): boolean {
  return selectMapped(editor, (range, doc) => moveWordBackwardRange(doc, range), count);
}

export function selectWordEnd(editor: EditorHost, count = 1): boolean {
  return selectMapped(editor, (range, doc) => moveWordEndRange(doc, range), count);
}

export function extendWordForward(editor: EditorHost, count = 1): boolean {
  const doc = editor.getDoc();
  return extendSelections(editor, range => cursorStart(doc, moveWordForwardRange(doc, range)), count);
}

export function extendWordBackward(editor: EditorHost, count = 1): boolean {
  const doc = editor.getDoc();
  return extendSelections(editor, range => cursorStart(doc, moveWordBackwardRange(doc, range)), count);
}

export function extendWordEnd(editor: EditorHost, count = 1): boolean {
  const doc = editor.getDoc();
  return extendSelections(editor, range => cursorStart(doc, moveWordEndRange(doc, range)), count);
}

export function moveLineStart(editor: EditorHost): boolean {
  return moveSelections(editor, range => editor.lineAt(range.head).from);
}

export function moveLineEnd(editor: EditorHost): boolean {
  return moveSelections(editor, range => lineEndCharacter(editor, range.head));
}

export function extendLineStart(editor: EditorHost): boolean {
  return extendSelections(editor, range => editor.lineAt(range.head).from);
}

export function extendLineEnd(editor: EditorHost): boolean {
  return extendSelections(editor, range => lineEndCharacter(editor, range.head));
}

export function extendToLine(editor: EditorHost, lineNumber: number): boolean {
  const targetLine = editor.line(clamp(lineNumber, 1, editor.getLineCount()));
  return extendSelections(editor, () => targetLine.from);
}

export function extendDocumentStart(editor: EditorHost): boolean {
  return extendSelections(editor, () => 0);
}

export function extendDocumentEnd(editor: EditorHost): boolean {
  const doc = editor.getDoc();
  return extendSelections(editor, range => Math.max(range.head, characterStart(doc, doc.length)));
}

export function jumpDocumentStart(editor: EditorHost): boolean {
  editor.setSelections([{ anchor: 0, head: 0 }], 0);
  return true;
}

export function jumpDocumentEnd(editor: EditorHost): boolean {
  const end = editor.getDocLength();
  editor.setSelections([{ anchor: end, head: end }], 0);
  return true;
}

export function selectAll(editor: EditorHost): boolean {
  editor.setSelections([{ anchor: 0, head: editor.getDocLength() }], 0);
  return true;
}

export function selectLine(editor: EditorHost): boolean {
  const doc = editor.getDoc();
  const lineCount = editor.getLineCount();
  const ranges = editor.getSelections().map(range => {
    const isForward = range.anchor <= range.head;
    const fromLine = editor.lineAt(rangeFrom(range));
    let toLine = editor.lineAt(lastCharacter(doc, range));
    if (range.linewise && toLine.number < lineCount) {
      toLine = editor.line(toLine.number + 1);
    }
    const end = toLine.number < lineCount ? toLine.to + 1 : toLine.to;
    return isForward
      ? { anchor: fromLine.from, head: end, linewise: true }
      : { anchor: end, head: fromLine.from, linewise: true };
  });
  editor.setSelections(ranges);
  return true;
}

export function deleteSelection(editor: EditorHost): boolean {
  const doc = editor.getDoc();
  const ranges = editor.getSelections()
    .map(range => {
      let from = rangeFrom(range);
      const to = selectedTo(doc, range);

      // A last line without a line break has none for `x` to include, so
      // deleting that line takes the one before it.
      if (range.linewise && to >= doc.length && doc[from - 1] === "\n" && !doc.slice(from).endsWith("\n")) {
        from -= 1;
      }
      return { from, to };
    })
    .sort((a, b) => b.from - a.from);

  for (const range of ranges) {
    editor.replaceRange(range.from, range.to, "");
  }
  return true;
}

export function yankSelection(editor: EditorHost): boolean {
  const doc = editor.getDoc();
  const text = editor.getSelections().map(range => {
    if (!isEmptyRange(range)) return doc.slice(rangeFrom(range), rangeTo(range));
    const line = editor.lineAt(range.head);
    return doc.slice(line.from, line.to);
  }).join("\n");
  editor.setRegister(text);
  return true;
}

export function undoEdit(editor: EditorHost): boolean {
  editor.undo();
  return true;
}

export function redoEdit(editor: EditorHost): boolean {
  editor.redo();
  return true;
}

function insertAt(editor: EditorHost, position: (range: SelectionRange) => number): boolean {
  editor.setSelections(editor.getSelections().map(range => {
    const head = position(range);
    return { anchor: head, head };
  }));
  return setMode(editor, "insert");
}

/** Enters insert mode with a cursor before each selection, or after it. Typing must not replace the selection. */
export function enterInsert(editor: EditorHost, after = false): boolean {
  const doc = editor.getDoc();
  return insertAt(editor, range => after ? selectedTo(doc, range) : rangeFrom(range));
}

export function enterInsertLineStart(editor: EditorHost): boolean {
  return insertAt(editor, range => editor.lineAt(rangeFrom(range)).from);
}

export function enterInsertLineEnd(editor: EditorHost): boolean {
  const doc = editor.getDoc();
  return insertAt(editor, range => editor.lineAt(lastCharacter(doc, range)).to);
}

/** Where lines above or below a selection go. */
function lineEdge(editor: EditorHost, doc: string, range: SelectionRange, direction: "above" | "below"): number {
  return direction === "above" ? editor.lineAt(rangeFrom(range)).from : editor.lineAt(lastCharacter(doc, range)).to;
}

function openLines(editor: EditorHost, direction: "above" | "below"): boolean {
  const doc = editor.getDoc();
  const insertions = editor.getSelections().map((range, index) => ({ at: lineEdge(editor, doc, range, direction), index }));

  for (const insertion of [...insertions].sort((a, b) => b.at - a.at || b.index - a.index)) {
    editor.replaceRange(insertion.at, insertion.at, "\n");
  }

  const next = insertions.map(insertion => {
    const insertionsBefore = insertions.filter(candidate => candidate.at < insertion.at).length;
    const samePositionBefore = insertions.filter(candidate => (
      candidate.at === insertion.at && candidate.index < insertion.index
    )).length;
    const head = insertion.at
      + insertionsBefore
      + samePositionBefore
      + (direction === "below" ? 1 : 0);
    return { anchor: head, head };
  });
  editor.setSelections(next);
  return setMode(editor, "insert");
}

export function openLineBelow(editor: EditorHost): boolean {
  return openLines(editor, "below");
}

export function openLineAbove(editor: EditorHost): boolean {
  return openLines(editor, "above");
}

export function changeSelection(editor: EditorHost): boolean {
  deleteSelection(editor);
  return setMode(editor, "insert");
}

export function joinLines(editor: EditorHost, selectSpaces = false): boolean {
  const doc = editor.getDoc();
  const lineCount = editor.getLineCount();
  const selections = editor.getSelections();
  if (lineCount <= 1) return false;

  const joinSpans: Array<{ from: number; to: number }> = [];

  for (const sel of selections) {
    const minLine = editor.lineAt(rangeFrom(sel)).number;
    const maxLine = editor.lineAt(lastCharacter(doc, sel)).number;
    const endLine = Math.min(lineCount, maxLine + (minLine === maxLine ? 1 : 0));

    for (let l = minLine; l < endLine; l++) {
      const lineInfo = editor.line(l);
      const newlinePos = lineInfo.to;
      if (newlinePos >= doc.length || doc[newlinePos] !== "\n") continue;

      let endPos = newlinePos + 1;
      while (endPos < doc.length && (doc[endPos] === " " || doc[endPos] === "\t")) {
        endPos++;
      }

      joinSpans.push({ from: newlinePos, to: endPos });
    }
  }

  if (joinSpans.length === 0) return false;

  const unique = Array.from(new Map(joinSpans.map(s => [`${s.from}:${s.to}`, s])).values())
    .sort((a, b) => b.from - a.from);

  for (const span of unique) {
    editor.replaceRange(span.from, span.to, " ");
  }

  if (selectSpaces) {
    const spaceSelections: SelectionRange[] = [];
    const ascending = [...unique].reverse();
    let delta = 0;
    for (const span of ascending) {
      const pos = span.from + delta;
      spaceSelections.push({ anchor: pos, head: pos + 1 });
      delta += 1 - (span.to - span.from);
    }
    if (spaceSelections.length > 0) {
      editor.setSelections(spaceSelections, 0);
    }
  }

  return true;
}

export function transformCase(editor: EditorHost, transform: (text: string) => string): boolean {
  const doc = editor.getDoc();
  const selections = editor.getSelections();
  if (selections.length === 0) return false;

  const spans = selections.map(range => {
    const from = rangeFrom(range);
    const to = selectedTo(doc, range);
    return { from, to, text: transform(doc.slice(from, to)) };
  }).sort((a, b) => b.from - a.from);

  for (const span of spans) {
    editor.replaceRange(span.from, span.to, span.text);
  }
  editor.setSelections(selections);
  return true;
}

export function toUpperCaseSelection(editor: EditorHost): boolean {
  return transformCase(editor, text => text.toUpperCase());
}

export function toLowerCaseSelection(editor: EditorHost): boolean {
  return transformCase(editor, text => text.toLowerCase());
}

export function swapCaseSelection(editor: EditorHost): boolean {
  return transformCase(editor, text => {
    let res = "";
    for (const ch of text) {
      const up = ch.toUpperCase();
      res += ch === up ? ch.toLowerCase() : up;
    }
    return res;
  });
}

export function trimSelections(editor: EditorHost): boolean {
  const doc = editor.getDoc();
  const nextSelections: SelectionRange[] = [];

  for (const range of editor.getSelections()) {
    const from = rangeFrom(range);
    const to = rangeTo(range);
    const text = doc.slice(from, to);

    const leadingWs = text.match(/^\s*/)?.[0].length ?? 0;
    const trailingWs = text.match(/\s*$/)?.[0].length ?? 0;

    const nextFrom = from + leadingWs;
    const nextTo = Math.max(nextFrom, to - trailingWs);

    if (nextFrom < nextTo) {
      nextSelections.push(
        range.anchor <= range.head
          ? { anchor: nextFrom, head: nextTo }
          : { anchor: nextTo, head: nextFrom }
      );
    }
  }

  if (nextSelections.length > 0) {
    editor.setSelections(nextSelections);
    return true;
  }
  return false;
}

/** Copies each selection to the next lines that are long enough for it. */
export function copySelectionsOnNextLines(editor: EditorHost, direction: 1 | -1 = 1, count = 1): boolean {
  const doc = editor.getDoc();
  const lineCount = editor.getLineCount();
  const currentSelections = editor.getSelections();
  const additions: SelectionRange[] = [];

  for (const sel of currentSelections) {
    const cursor = cursorStart(doc, sel);
    const anchor = sel.head < sel.anchor ? characterStart(doc, sel.anchor) : sel.anchor;
    const anchorLine = editor.lineAt(anchor);
    const cursorLine = editor.lineAt(cursor);
    const height = Math.abs(cursorLine.number - anchorLine.number) + 1;

    for (let i = 1, copies = 0; copies < count; i++) {
      const lineOffset = direction * i * height;
      const first = Math.min(anchorLine.number, cursorLine.number) + lineOffset;
      if (first < 1 || first + height - 1 > lineCount) {
        break;
      }

      const anchorTarget = editor.line(anchorLine.number + lineOffset);
      const cursorTarget = editor.line(cursorLine.number + lineOffset);
      const nextAnchor = columnPos(anchorTarget, anchor - anchorLine.from);
      const nextCursor = columnPos(cursorTarget, cursor - cursorLine.from);
      if (nextAnchor <= anchorTarget.to && nextCursor <= cursorTarget.to) {
        const copy = isEmptyRange(sel) ? { anchor: nextCursor, head: nextCursor } : characterRange(doc, nextAnchor, nextCursor);
        additions.push({ ...copy, linewise: sel.linewise });
        copies += 1;
      }
    }
  }

  if (additions.length > 0) {
    editor.setSelections([...currentSelections, ...additions]);
    return true;
  }
  return false;
}

function addEmptyLines(editor: EditorHost, direction: "above" | "below"): boolean {
  const doc = editor.getDoc();
  const selections = editor.getSelections();
  const positions = selections.map(range => lineEdge(editor, doc, range, direction)).sort((a, b) => b - a);
  for (const at of positions) {
    editor.replaceRange(at, at, "\n");
  }
  // The same characters stay selected. An editor would move an edge at an insertion to either side.
  const moved = (pos: number) => pos + positions.filter(at => direction === "above" ? at <= pos : at < pos).length;
  editor.setSelections(selections.map(range => {
    const from = moved(rangeFrom(range));
    const to = isEmptyRange(range) ? from : moved(rangeTo(range) - 1) + 1;
    return range.head < range.anchor ? { ...range, anchor: to, head: from } : { ...range, anchor: from, head: to };
  }));
  return true;
}

export function addEmptyLineBelow(editor: EditorHost): boolean {
  return addEmptyLines(editor, "below");
}

export function addEmptyLineAbove(editor: EditorHost): boolean {
  return addEmptyLines(editor, "above");
}

export function reduceToCursor(editor: EditorHost): boolean {
  const doc = editor.getDoc();
  const next = editor.getSelections().map(range => {
    const head = cursorStart(doc, range);
    return { anchor: head, head };
  });
  editor.setSelections(next);
  return true;
}

export function flipSelectionDirection(editor: EditorHost): boolean {
  const next = editor.getSelections().map(range => ({
    anchor: range.head,
    head: range.anchor,
    linewise: range.linewise
  }));
  editor.setSelections(next);
  return true;
}

export function ensureForwardDirection(editor: EditorHost): boolean {
  const next = editor.getSelections().map(range => ({
    anchor: Math.min(range.anchor, range.head),
    head: Math.max(range.anchor, range.head),
    linewise: range.linewise
  }));
  editor.setSelections(next);
  return true;
}

export function clearOtherSelections(editor: EditorHost): boolean {
  const selections = editor.getSelections();
  if (selections.length > 0) {
    editor.setSelections([selections[0]], 0);
    return true;
  }
  return false;
}

export function clearMainSelection(editor: EditorHost): boolean {
  const selections = editor.getSelections();
  if (selections.length > 1) {
    editor.setSelections(selections.slice(1), 0);
    return true;
  }
  return false;
}

export const portableCommands = {
  setMode,
  moveLeft,
  moveRight,
  moveDown,
  moveUp,
  extendLeft,
  extendRight,
  extendDown,
  extendUp,
  selectWordForward,
  selectWordBackward,
  selectWordEnd,
  extendWordForward,
  extendWordBackward,
  extendWordEnd,
  moveLineStart,
  moveLineEnd,
  extendLineStart,
  extendLineEnd,
  extendToLine,
  extendDocumentStart,
  extendDocumentEnd,
  jumpDocumentStart,
  jumpDocumentEnd,
  selectAll,
  selectLine,
  joinLines,
  copySelectionsOnNextLines,
  toUpperCaseSelection,
  toLowerCaseSelection,
  swapCaseSelection,
  trimSelections,
  addEmptyLineBelow,
  addEmptyLineAbove,
  reduceToCursor,
  flipSelectionDirection,
  ensureForwardDirection,
  clearOtherSelections,
  clearMainSelection,
  deleteSelection,
  yankSelection,
  undoEdit,
  redoEdit,
  enterInsert,
  enterInsertLineStart,
  enterInsertLineEnd,
  openLineBelow,
  openLineAbove,
  changeSelection
};
