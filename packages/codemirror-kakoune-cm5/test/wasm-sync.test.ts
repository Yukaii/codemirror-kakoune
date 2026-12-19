import type { KakouneLineChange } from "kakoune-wasm";
import {
  charAfter,
  charBefore,
  kakouneToSelection,
  lineChangeToEdit,
  selectionToKakoune,
  type LineSource,
} from "../src/wasm/sync";

function makeDoc(text: string): LineSource & { text: string } {
  const lines = text.split("\n");
  return {
    text,
    lineCount: () => lines.length,
    getLine: (line: number) => lines[line],
  };
}

function posToOffset(lines: string[], pos: { line: number; ch: number }): number {
  let offset = 0;
  for (let i = 0; i < pos.line; i++) offset += lines[i].length + 1;
  return offset + pos.ch;
}

/** Apply Kakoune line changes to a CM5-style string document (reverse order). */
function applyChanges(text: string, changes: KakouneLineChange[]): string {
  let current = text;
  for (const change of [...changes].reverse()) {
    const lines = current.split("\n");
    const doc = makeDoc(current);
    const edit = lineChangeToEdit(doc, change);
    const from = posToOffset(lines, edit.from);
    const to = posToOffset(lines, edit.to);
    current = current.slice(0, from) + edit.text + current.slice(to);
  }
  return current;
}

/** Reference: apply line changes to the Kakoune view of the text (doc + "\n"). */
function reference(text: string, changes: KakouneLineChange[]): string {
  const lines = (text + "\n").split(/(?<=\n)/);
  for (const [line, removed, inserted] of [...changes].reverse()) {
    lines.splice(line, removed, ...inserted.split(/(?<=\n)/).filter(Boolean));
  }
  return lines.join("").slice(0, -1);
}

describe("lineChangeToEdit", () => {
  const cases: Array<[string, string, KakouneLineChange[]]> = [
    ["edit middle line", "a\nb\nc", [[1, 1, "B\n"]]],
    ["edit last line", "a\nb", [[1, 1, "B\n"]]],
    ["delete last line", "a\nb\nc", [[2, 1, ""]]],
    ["delete last two lines", "a\nb\nc", [[1, 2, ""]]],
    ["delete first line", "a\nb", [[0, 1, ""]]],
    ["append lines after the end", "a", [[1, 0, "x\ny\n"]]],
    ["insert before first", "a", [[0, 0, "z\n"]]],
    ["doc with trailing newline", "a\n", [[1, 1, "end\n"]]],
    ["empty doc gets text", "", [[0, 1, "hello\n"]]],
    ["everything replaced by empty line", "a\nb", [[0, 2, "\n"]]],
    ["several changes", "1\n2\n3\n4\n5", [[0, 1, "one\n"], [2, 1, ""], [4, 1, "five\nsix\n"]]],
  ];

  it.each(cases)("%s", (_name, text, changes) => {
    expect(applyChanges(text, changes)).toBe(reference(text, changes));
  });

  it("matches the reference on random edits", () => {
    let seed = 7;
    const rand = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) % n);
    for (let iter = 0; iter < 2000; iter++) {
      const lineCount = 1 + rand(5);
      const text = Array.from({ length: lineCount }, (_, i) => "x".repeat(rand(3)) + i).join("\n") + (rand(2) ? "\n" : "");
      const total = text.split("\n").length;
      const changes: KakouneLineChange[] = [];
      let line = rand(2);
      while (line <= total && changes.length < 3) {
        const removed = Math.min(rand(3), total - line);
        const added = rand(3);
        // Kakoune never leaves a buffer with zero lines.
        if (removed === total && added === 0) break;
        changes.push([line, removed, Array.from({ length: added }, (_, i) => `n${i}\n`).join("")]);
        line += removed + 1 + rand(2);
      }
      const got = applyChanges(text, changes);
      const want = reference(text, changes);
      if (got !== want) throw new Error(JSON.stringify({ text, changes, got, want }));
    }
  });
});

describe("selections", () => {
  it("makes inclusive Kakoune ranges half-open, keeping the direction", () => {
    const doc = makeDoc("hello world");
    const { ranges, cursors, mainIndex } = kakouneToSelection(doc, {
      main: 1,
      ranges: [[0, 0, 0, 4], [0, 10, 0, 6]],
    });
    expect(ranges).toEqual([
      { anchor: { line: 0, ch: 0 }, head: { line: 0, ch: 5 } },
      { anchor: { line: 0, ch: 11 }, head: { line: 0, ch: 6 } },
    ]);
    expect(cursors).toEqual([
      { line: 0, ch: 4 },
      { line: 0, ch: 6 },
    ]);
    expect(mainIndex).toBe(1);
  });

  it("selecting a line end covers its newline, and the virtual final newline clamps", () => {
    const doc = makeDoc("ab\ncd");
    const { ranges } = kakouneToSelection(doc, {
      main: 0,
      ranges: [[0, 0, 0, 2], [1, 0, 1, 2]],
    });
    expect(ranges).toEqual([
      { anchor: { line: 0, ch: 0 }, head: { line: 1, ch: 0 } },
      { anchor: { line: 1, ch: 0 }, head: { line: 1, ch: 2 } },
    ]);
  });

  it("round trips through CodeMirror 5", () => {
    const doc = makeDoc("😀 abc\nxyz");
    const expected = [[0, 0, 0, 2], [0, 5, 0, 3], [1, 1, 1, 1]] as const; // 😀 is 2 UTF-16 units
    const { ranges } = kakouneToSelection(doc, {
      main: 0,
      ranges: expected.map((r) => [...r]) as [number, number, number, number][],
    });
    expect(selectionToKakoune(doc, ranges)).toEqual(expected.map((r) => [...r]));
  });

  it("an empty CodeMirror 5 range selects the character after it", () => {
    const doc = makeDoc("abc");
    expect(selectionToKakoune(doc, [{ anchor: { line: 0, ch: 1 }, head: { line: 0, ch: 1 } }])).toEqual([[0, 1, 0, 1]]);
  });

  it("steps over surrogate pairs and line boundaries", () => {
    const doc = makeDoc("a😀b\nc");
    expect(charAfter(doc, { line: 0, ch: 1 })).toEqual({ line: 0, ch: 3 });
    expect(charBefore(doc, { line: 0, ch: 3 })).toEqual({ line: 0, ch: 1 });
    expect(charAfter(doc, { line: 0, ch: 4 })).toEqual({ line: 1, ch: 0 });
    expect(charBefore(doc, { line: 1, ch: 0 })).toEqual({ line: 0, ch: 4 });
  });
});
