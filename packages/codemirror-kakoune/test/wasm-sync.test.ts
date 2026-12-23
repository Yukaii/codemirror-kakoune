import { ChangeSet, EditorSelection, Text } from "@codemirror/state";
import type { KakouneLineChange, KakouneSelections } from "kakoune-wasm";
import { charAfter, charBefore, kakouneToSelection, lineChangesToSpecs, selectionToKakoune } from "../src/wasm/sync";

const doc = (s: string) => Text.of(s.split("\n"));

/** Reference: apply line changes to the Kakoune view of the text (doc + "\n"). */
function reference(text: string, changes: KakouneLineChange[]): string {
  const lines = (text + "\n").split(/(?<=\n)/);
  for (const [line, removed, inserted] of [...changes].reverse())
    lines.splice(line, removed, ...inserted.split(/(?<=\n)/).filter(Boolean));
  return lines.join("").slice(0, -1);
}

function apply(text: string, changes: KakouneLineChange[], selections?: KakouneSelections): string {
  const d = doc(text);
  return ChangeSet.of(lineChangesToSpecs(d, changes, selections), d.length).apply(d).toString();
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

  it("replaces only what differs in the lines", () => {
    const d = doc("one two\na😀b\nend");
    expect(lineChangesToSpecs(d, [[0, 1, "one x two\n"], [1, 1, "a😁b\n"], [2, 1, "ed\n"]])).toEqual([
      { from: 4, to: 4, insert: "x " },
      { from: 9, to: 11, insert: "😁" }, // the first UTF-16 half is the same
      { from: 14, to: 15, insert: "" },
    ]);
    // 😀 and 🈀 end with the same UTF-16 half.
    expect(lineChangesToSpecs(doc("😀"), [[0, 1, "🈀\n"]])).toEqual([{ from: 0, to: 2, insert: "🈀" }]);
  });

  it("keeps the text in between when lines are joined, split or indented", () => {
    const inserted = (text: string, change: KakouneLineChange) =>
      lineChangesToSpecs(doc(text), [change]).map(({ from, to, insert }) => [doc(text).sliceString(from, to), insert]);
    expect(inserted("one\n  two\n    three\nfour", [0, 4, "one two three four\n"])).toEqual([["\n ", ""], ["\n   ", ""], ["\n", " "]]);
    expect(inserted("one two three", [0, 1, "one\ntwo\nthree\n"])).toEqual([[" ", "\n"], [" ", "\n"]]);
    expect(inserted("first\nsecond", [0, 2, "\tfirst\n\tsecond\n"])).toEqual([["", "\t"], ["", "\t"]]);
    // More than what is compared character by character.
    const long = "0123456789".repeat(20);
    expect(inserted(`first\n${long}\nlast line, which is still as it was before`, [0, 3, "First\nlast line, which is still as it was before!\n"])).toEqual([
      ["f", "F"], [`${long}\n`, ""], ["", "!"],
    ]);
  });

  it("changes only the words or characters that differ", () => {
    const parts = (text: string, next: string) =>
      lineChangesToSpecs(doc(text), [[0, text.split("\n").length, `${next}\n`]]).map(({ from, to, insert }) => [text.slice(from, to), insert]);
    // `~`: each character keeps its place.
    expect(parts("one 1234 two", "ONE 1234 TWO")).toEqual([["one", "ONE"], ["two", "TWO"]]);
    expect(parts("a 1 b\n\nc.d", "A 1 B\n\nC.D")).toEqual([["a", "A"], ["b", "B"], ["c", "C"], ["d", "D"]]);
    expect(parts("a😀b😁c", "x😀x🈀x")).toEqual([["a", "x"], ["b😁c", "x🈀x"]]);
    // The same length by chance.
    expect(parts("one two three four", "wo three four five")).toEqual([["one t", ""], ["", " five"]]);
    // Short words in between.
    expect(parts("foo a bar", "first a second")).toEqual([["oo", "irst"], ["bar", "second"]]);
    // Lines stay apart, even if nothing in them is the same.
    const rows = (row: string) => Array.from({ length: 3 }, () => row.repeat(50)).join("\n");
    expect(parts(rows("ab"), rows("xyz")).length).toBe(3);
  });

  it("takes little time for many or long lines", () => {
    const words = (length: number) => "lorem ipsum, dolor sit-amet ".repeat(length / 28 + 1).slice(0, length);
    for (const length of [80, 1000, 200_000]) {
      const text = Array.from({ length: 200_000 / length }, () => words(length)).join("\n");
      const count = text.split("\n").length;
      const nexts = [
        text.toUpperCase(),
        text.replace(/\w+/g, "X"),
        [...text].reverse().join(""),
        text.replace(/(.)./g, "$1"),
        `${text.replace(/[a-y]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 1))}!`,
      ];
      for (const next of nexts) {
        const start = process.cpuUsage();
        const specs = lineChangesToSpecs(doc(text), [[0, count, `${next}\n`]]);
        expect(process.cpuUsage(start).user / 1000).toBeLessThan(2000);
        expect(ChangeSet.of(specs, text.length).apply(doc(text)).toString() === next).toBe(true);
      }
    }
    // More changes than fit on the stack as arguments.
    const many = "a b ".repeat(200_000);
    expect(apply(many, [[0, 1, `${many.toUpperCase()}\n`]]) === many.toUpperCase()).toBe(true);
  });

  it("makes no more than some hundred changes in one line, and still changes every character", () => {
    const line = "const aB = (x) => fooBar(x, 1); ".repeat(3000);
    const swap = (text: string) => text.replace(/[a-z]/gi, (ch) => (ch < "a" ? ch.toLowerCase() : ch.toUpperCase()));
    const text = [line, "aB c", line, "aB c"].join("\n");
    const specs = lineChangesToSpecs(doc(text), [[0, 4, `${swap(text)}\n`]]);
    expect(ChangeSet.of(specs, text.length).apply(doc(text)).toString() === swap(text)).toBe(true);
    const inLine = (n: number) => specs.filter(({ from }) => doc(text).lineAt(from).number === n);
    expect(inLine(1).length).toBeLessThanOrEqual(500);
    expect(inLine(3).length).toBeLessThanOrEqual(500);
    // Other lines keep theirs.
    expect(inLine(4).map(({ insert }) => insert)).toEqual(["Ab", "C"]);
    // Many lines with few changes do too.
    const many = Array(2000).fill("a 1 a").join("\n");
    expect(lineChangesToSpecs(doc(many), [[0, 2000, `${swap(many)}\n`]])).toHaveLength(4000);
  });

  it("never splits a surrogate pair", () => {
    const pairs = ["😀", "😁", "🈀", "a", "b", "\n"];
    let seed = 3;
    const rand = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
    const some = () => Array.from({ length: 1 + rand(14) }, () => pairs[rand(pairs.length)]).join("");
    for (let i = 0; i < 1000; i++) {
      const text = some();
      const next = some();
      const change: KakouneLineChange = [0, text.split("\n").length, `${next}\n`];
      expect(apply(text, [change])).toBe(next);
      for (const { from, to, insert } of lineChangesToSpecs(doc(text), [change])) {
        for (const pos of [from, to]) expect(/^[\ud800-\udbff][\udc00-\udfff]$/.test(text.slice(pos - 1, pos + 1))).toBe(false);
        expect(insert).not.toMatch(/^[\udc00-\udfff]|[\ud800-\udbff]$/);
      }
    }
  });

  it("puts typed and deleted text at the cursor when it could be in several places", () => {
    const at = (line: number, col: number) => ({ main: 0, ranges: [[line, col, line, col]] as [number, number, number, number][] });
    // "a w|wo", "aa|a" and a backspace in "aa|a"
    expect(lineChangesToSpecs(doc("a wo"), [[0, 1, "a wwo\n"]], at(0, 3))).toEqual([{ from: 2, to: 2, insert: "w" }]);
    expect(lineChangesToSpecs(doc("aa"), [[0, 1, "aaa\n"]], at(0, 2))).toEqual([{ from: 1, to: 1, insert: "a" }]);
    expect(lineChangesToSpecs(doc("aaa"), [[0, 1, "aa\n"]], at(0, 1))).toEqual([{ from: 1, to: 2, insert: "" }]);
    // After another change that added a line.
    expect(lineChangesToSpecs(doc("x\ny\na wo"), [[0, 1, "x\nx\n"], [2, 1, "a wwo\n"]], at(3, 3))[1]).toEqual({ from: 6, to: 6, insert: "w" });
    // The cursor is not where the text changed.
    expect(lineChangesToSpecs(doc("one two"), [[0, 1, "on two\n"]], at(0, 5))).toEqual([{ from: 2, to: 3, insert: "" }]);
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
      const want = reference(text, changes);
      // Wherever the cursor is, only the position of the change may depend on it.
      const line0 = rand(want.split("\n").length);
      const col = rand(want.split("\n")[line0].length + 1);
      const got = apply(text, changes, { main: 0, ranges: [[line0, col, line0, col]] });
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
