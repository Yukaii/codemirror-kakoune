import { ChangeSet, EditorSelection, Text } from "@codemirror/state";
import type { KakouneLineChange } from "kakoune-wasm";
import { charAfter, charBefore, kakouneToSelection, lineChangesToSpecs, selectionToKakoune } from "../src/wasm/sync";

const doc = (s: string) => Text.of(s.split("\n"));

/** Reference: apply line changes to the Kakoune view of the text (doc + "\n"). */
function reference(text: string, changes: KakouneLineChange[]): string {
  const lines = (text + "\n").split(/(?<=\n)/);
  for (const [line, removed, inserted] of [...changes].reverse())
    lines.splice(line, removed, ...inserted.split(/(?<=\n)/).filter(Boolean));
  return lines.join("").slice(0, -1);
}

function apply(text: string, changes: KakouneLineChange[]): string {
  const d = doc(text);
  return ChangeSet.of(lineChangesToSpecs(d, changes), d.length).apply(d).toString();
}

describe("lineChangesToSpecs", () => {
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
    expect(apply(text, changes)).toBe(reference(text, changes));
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
      const got = apply(text, changes), want = reference(text, changes);
      if (got !== want) throw new Error(JSON.stringify({ text, changes, got, want }));
    }
  });
});

describe("selections", () => {
  it("makes inclusive Kakoune ranges half-open, keeping the direction", () => {
    const d = doc("hello world");
    const { selection, cursors } = kakouneToSelection(d, { main: 1, ranges: [[0, 0, 0, 4], [0, 10, 0, 6]] });
    expect(selection.ranges.map((r) => [r.anchor, r.head])).toEqual([[0, 5], [11, 6]]);
    expect(cursors).toEqual([4, 6]);
    expect(selection.mainIndex).toBe(1);
  });

  it("selecting a line end covers its newline, and the virtual final newline clamps", () => {
    const d = doc("ab\ncd");
    const { selection } = kakouneToSelection(d, { main: 0, ranges: [[0, 0, 0, 2], [1, 0, 1, 2]] });
    expect(selection.ranges.map((r) => [r.from, r.to])).toEqual([[0, 3], [3, 5]]);
  });

  it("round trips through CodeMirror", () => {
    const d = doc("😀 abc\nxyz");
    const ranges = [[0, 0, 0, 2], [0, 5, 0, 3], [1, 1, 1, 1]] as const; // 😀 is 2 UTF-16 units
    const { selection } = kakouneToSelection(d, { main: 0, ranges: ranges.map((r) => [...r]) as never });
    expect(selectionToKakoune(d, selection)).toEqual(ranges.map((r) => [...r]));
  });

  it("an empty CodeMirror range selects the character after it", () => {
    const d = doc("abc");
    expect(selectionToKakoune(d, EditorSelection.create([EditorSelection.cursor(1)]))).toEqual([[0, 1, 0, 1]]);
  });

  it("steps over surrogate pairs", () => {
    const d = doc("a😀b");
    expect(charAfter(d, 1)).toBe(3);
    expect(charBefore(d, 3)).toBe(1);
  });
});
