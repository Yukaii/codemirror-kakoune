import { readFileSync } from "node:fs";
import { join } from "node:path";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { buildKakouneCommands, kakoune, KakouneKeyProcessor, kakouneStateField } from "../src";
import {
  setKakouneJumpStateEffect,
  setKakouneReplaceInsertAnchorsEffect,
  setKakouneSearchSelectionEffect,
  setKakouneSelectionHistoryEffect,
  setKakouneSelectSelectionEffect,
  setKakouneSplitSelectionEffect
} from "../src/state";

// Expected results were checked with Kakoune 2026.05.21. Keys go through the
// DOM handlers, as in a host page.

const named: Record<string, string> = {
  Esc: "Escape", Enter: "Enter", Space: " ", Tab: "Tab", Left: "ArrowLeft", Backspace: "Backspace"
};

function createView(doc: string, selection: EditorSelection | { anchor: number; head?: number } = { anchor: 0 }): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  return new EditorView({ state: EditorState.create({ doc, selection, extensions: [kakoune()] }), parent });
}

/** Presses keys written like Kakoune's: `xyp`, `f<Space>`, `<A-i>w`. */
function press(view: EditorView, keys: string): void {
  for (const [token] of keys.matchAll(/<[^<>]+>|[^]/g)) {
    const [, modifier, name] = token.match(/^<(?:([AC])-)?([^<>]+)>$/) ?? [];
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", {
      key: name ? named[name] ?? name : token,
      altKey: modifier === "A",
      shiftKey: modifier === "A" && name !== name.toLowerCase(),
      ctrlKey: modifier === "C",
      bubbles: true,
      cancelable: true
    }));
  }
}

/** Types text the way the browser does: over the selection. */
function type(view: EditorView, text: string): void {
  view.dispatch(view.state.replaceSelection(text), { userEvent: "input.type" });
}

function selected(view: EditorView): string[] {
  return view.state.selection.ranges.map(range => view.state.sliceDoc(range.from, range.to));
}

function run(doc: string, keys: string, selection?: EditorSelection | { anchor: number; head?: number }): string {
  const view = createView(doc, selection);
  press(view, keys);
  return view.state.doc.toString();
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("yanking and pasting lines", () => {
  it.each([
    ["one\ntwo\nthree\n", "xyp", "one\none\ntwo\nthree\n"],
    ["one\ntwo\nthree\n", "xyP", "one\none\ntwo\nthree\n"],
    ["one\ntwo\nthree\n", "xdp", "two\none\nthree\n"],
    ["one\ntwo\nthree\n", "xyjp", "one\ntwo\none\nthree\n"],
    ["one\ntwo\nthree\n", "xy;<A-p>", "one\none\ntwo\nthree\n"]
  ])("%j, %s", (doc, keys, expected) => {
    expect(run(doc, keys)).toBe(expected);
  });

  it("pastes whole lines between lines from the middle of a line", () => {
    const view = createView("one\ntwo\nthree\n");
    press(view, "xy");
    view.dispatch({ selection: { anchor: 5 } });
    press(view, "p");
    expect(view.state.doc.toString()).toBe("one\ntwo\none\nthree\n");
    press(view, "P");
    expect(view.state.doc.toString()).toBe("one\none\ntwo\none\nthree\n");
  });

  it("pastes all yanked lines between lines", () => {
    const view = createView("a\nb\nc\n", EditorSelection.create([EditorSelection.range(0, 2), EditorSelection.range(2, 4)]));
    press(view, "y");
    view.dispatch({ selection: { anchor: 4 } });
    press(view, "<A-p>");
    expect(view.state.doc.toString()).toBe("a\nb\nc\na\nb\n");
  });

  it("yanks only the selected line", () => {
    const view = createView("one\ntwo");
    press(view, "xy");
    expect(view.state.field(kakouneStateField).register).toBe("one\n");
  });

  it("handles a last line without a line break", () => {
    expect(run("one\ntwo", "xyp", { anchor: 4 })).toBe("one\ntwo\ntwo");
    expect(run("one\ntwo", "xyP", { anchor: 4 })).toBe("one\ntwo\ntwo");
    expect(run("one\ntwo", "xdp", { anchor: 0 })).toBe("two\none");
    expect(run("one\ntwo", "xy;<A-p>", { anchor: 4 })).toBe("one\ntwo\ntwo");
  });

  // A guard: this worked before.
  it("treats a selection that ends in a line break as lines, however it was made", () => {
    expect(run("one\ntwo\nthree\n", "yp", { anchor: 0, head: 4 })).toBe("one\none\ntwo\nthree\n");
  });

  it("does not treat text yanked after a line as a line", () => {
    const view = createView("one two\nthree\n");
    press(view, "xy");
    view.dispatch({ selection: { anchor: 0 } });
    press(view, "eyp");
    expect(view.state.doc.toString()).toBe("oneone two\nthree\n");
  });

  it("replaces a selection with a yanked line, line break included", () => {
    const view = createView("one\ntwo\nthree\n");
    press(view, "xy");
    view.dispatch({ selection: { anchor: 4, head: 8 } });
    press(view, "R");
    expect(view.state.doc.toString()).toBe("one\none\nthree\n");
  });
});

describe("deleting at the end of a document without a final line break", () => {
  it("keeps the line break before a deleted word", () => {
    const view = createView("one\ntwo");
    press(view, "x");
    view.dispatch({ selection: { anchor: 4 } });
    press(view, "wd");
    expect(view.state.doc.toString()).toBe("one\n");
  });

  it("keeps the line break when a motion selects the same text as x did", () => {
    expect(run("one\ntwo", "xbd", { anchor: 4 })).toBe("one\n");
  });

  // A guard: this worked before.
  it("still deletes the whole last line, in either direction", () => {
    expect(run("one\ntwo", "xd", { anchor: 4 })).toBe("one");
    expect(run("one\ntwo", "x<A-;>d", { anchor: 4 })).toBe("one");
    expect(run("one\ntwo", "x<A-;><A-:>d", { anchor: 4 })).toBe("one");
  });

  it("keeps the line before the last one when that has its own line break", () => {
    expect(run("one\n\ntwo\n", "xd", { anchor: 5 })).toBe("one\n\n");
    expect(run("one\n\ntwo\n", "xdp", { anchor: 5 })).toBe("one\n\ntwo\n");
  });
});

describe("i", () => {
  it.each([
    ["a forward selection", { anchor: 4, head: 8 }],
    ["a backward selection", { anchor: 8, head: 4 }]
  ])("inserts before %s and keeps it", (_name, selection) => {
    const view = createView("one two three", selection);
    press(view, "i");
    type(view, "X");
    expect(view.state.doc.toString()).toBe("one Xtwo three");
  });

  it("inserts before every selection", () => {
    const view = createView("one two", EditorSelection.create([EditorSelection.range(0, 3), EditorSelection.range(7, 4)]));
    press(view, "i");
    type(view, "X");
    expect(view.state.doc.toString()).toBe("Xone Xtwo");
  });
});

describe("keys that wait for a character", () => {
  // Every key here also starts a command of its own.
  it.each(["r", ":", "\"", "Q", "q", "+", ".", "V", "f", "5", "|", "/", "%"])("f takes %s", char => {
    const view = createView(`ab${char}cd`);
    press(view, `f${char}`);
    expect(selected(view)).toEqual([`ab${char}`]);
    // Nothing is left waiting.
    press(view, "l");
    expect(view.state.selection.main.empty).toBe(true);
    expect(view.state.doc.toString()).toBe(`ab${char}cd`);
  });

  it.each(["r", ":", "\"", "Q", "+"])("r takes %s", char => {
    expect(run("abc", `r${char}`)).toBe(`${char}bc`);
  });

  it("r takes Space, Enter and Tab, and ignores keys without a character", () => {
    expect(run("abc", "r<Space>")).toBe(" bc");
    expect(run("abc", "r<Enter>")).toBe("\nbc");
    expect(run("abc", "r<Tab>")).toBe("\tbc");
    expect(run("abc", "r<Left>")).toBe("abc");
  });

  it("r keeps the selection and its direction", () => {
    for (const selection of [{ anchor: 0, head: 2 }, { anchor: 2, head: 0 }]) {
      const view = createView("abc", selection);
      press(view, "rx");
      expect(view.state.selection.main.toJSON()).toEqual(selection);
    }
  });

  it("macros record that character", () => {
    const view = createView("one two two");
    const processor = new KakouneKeyProcessor(buildKakouneCommands());
    for (const key of "QftQ") processor.handle("select", key, view);
    expect(view.state.field(kakouneStateField).namedRegisters.get("@")).toBe("ft");
    processor.handle("select", "q", view);
    expect(selected(view)).toEqual(["two t"]);
  });

  it(". repeats an insert with that character", () => {
    const view = createView("ab");
    const processor = new KakouneKeyProcessor(buildKakouneCommands());
    for (const key of ["y", "i", "<C-r>", "\"", "-", "<Esc>", "."]) {
      processor.handle(view.state.field(kakouneStateField).mode, key, view);
    }
    expect(view.state.doc.toString()).toBe("a-a-ab");
  });

  it("the second key of a sequence is not a mapping, . or +", () => {
    const view = createView("one two", { anchor: 5 });
    const processor = new KakouneKeyProcessor(buildKakouneCommands());
    processor.setNormalMappings(new Map([["h", ["d"]]]));
    for (const key of ["i", "x", "<Esc>", "g", "h", "g", ".", "g", "+"]) {
      processor.handle(view.state.field(kakouneStateField).mode, key, view);
    }
    expect(view.state.doc.toString()).toBe("one txwo");
    expect(view.state.selection.main.head).toBe(0);
    expect(view.state.field(kakouneStateField).selectionRepeatCount).toBe(1);
  });

  it("r replaces every selected character", () => {
    expect(run("abc def", "rx", { anchor: 0, head: 4 })).toBe("xxxxdef");
    expect(run("a👍c", "rx", { anchor: 0, head: 4 })).toBe("xxx");
  });

  it("f takes a key that is mapped or repeats an insert", () => {
    const view = createView("ab.cd");
    press(view, "f<Esc>");
    press(view, "f.");
    expect(selected(view)).toEqual(["ab."]);
  });

  it("Escape only cancels the wait", () => {
    const view = createView("ab cd", EditorSelection.create([EditorSelection.range(0, 2), EditorSelection.range(3, 5)]));
    press(view, "f<Esc>");
    expect(selected(view)).toEqual(["ab", "cd"]);
    press(view, "h");
    expect(selected(view)).toEqual(["", ""]);
  });

  it("`:` commits with Enter and deletes with Backspace", () => {
    const onExecuteCommand = jest.fn();
    const view = new EditorView({ state: EditorState.create({ doc: "abc", extensions: [kakoune({ onExecuteCommand })] }), parent: document.body });
    press(view, ":ww<Backspace>r<Space>x<Enter>");
    expect(onExecuteCommand).toHaveBeenCalledWith("wr", ["x"], "wr x", view);
  });

  it("does not take keys of an unfinished sequence for commands", () => {
    const view = createView("abc");
    press(view, "g:");
    press(view, "d");
    expect(view.state.doc.toString()).toBe("bc");
  });

  it.each(["grl", "gdl", "vrl", "<A-i>rl"])("drops the key that does not complete a sequence: %s", keys => {
    const view = createView("abcdef\n");
    press(view, keys);
    expect(view.state.doc.toString()).toBe("abcdef\n");
    expect(describeSelections(view)).toBe("1.2,1.2");
  });

  it("macros replay Escape and Enter", () => {
    const view = createView("one\ntwo\n");
    const processor = new KakouneKeyProcessor(buildKakouneCommands());
    const keys = (names: string[]) => names.forEach(key => processor.handle(view.state.field(kakouneStateField).mode, key, view));
    keys(["Q", "i", "-", "<Esc>", "j", "Q", "q"]);
    expect(view.state.field(kakouneStateField).mode).toBe("select");
    expect(view.state.doc.toString()).toBe("-one\nt-wo\n");
  });
});

describe("finding characters", () => {
  const at = (from: number, head = from) => ({ anchor: from, head });
  it.each([
    ["fd", at(0), "abcd"],
    ["td", at(0), "abc"],
    ["2fc", at(0), "abcdeabc"],
    ["fdfd", at(0), "deabcd"],
    ["tdtd", at(0), "c"],
    ["Fd", at(1), "bcd"],
    ["Td", at(1), "bc"],
    ["fa", at(0, 5), "ea"],
    ["<A-f>b", at(6), "bcdeab"],
    ["<A-t>b", at(6), "cdeab"],
    ["<A-F>b", at(5), "bcdea"],
    ["<A-F>c", at(7, 5), "cdeab"],
    ["<A-T>a", at(2, 5), "bc"]
  ])("%s from %j", (keys, selection, expected) => {
    const view = createView("abcdeabcde\n", selection);
    const processor = new KakouneKeyProcessor(buildKakouneCommands());
    for (const [key] of keys.matchAll(/<[^<>]+>|[^]/g)) processor.handle("select", key, view);
    expect(selected(view)).toEqual([expected]);
  });

  it("finds a line break and a space", () => {
    const view = createView("a b\nc");
    press(view, "f<Space>");
    expect(selected(view)).toEqual(["a "]);
    press(view, "f<Enter>");
    expect(selected(view)).toEqual([" b\n"]);
  });
});

describe("motions after a selection", () => {
  it.each([
    ["w;", 3], ["el", 3], ["eh", 1],
    ["xj", 16], ["xk", 10], ["x;", 10], ["xl", 11], ["xgh", 0]
  ])("%s starts from the last selected character", (keys, expected) => {
    const view = createView("one wo two\nthree\nfour\n");
    press(view, keys);
    expect(view.state.selection.main.toJSON()).toEqual({ anchor: expected, head: expected });
  });
});

/** Selections as Kakoune prints them: `line.column,line.column`, both characters included. */
function describeSelections(view: EditorView): string {
  const { doc, selection } = view.state;
  const position = (pos: number) => `${doc.lineAt(pos).number}.${pos - doc.lineAt(pos).from + 1}`;
  return selection.ranges.map(({ anchor, head }) => (
    `${position(head < anchor ? anchor - 1 : anchor)},${position(head > anchor ? head - 1 : head)}`
  )).join(" ");
}

function handle(view: EditorView, keys: string): void {
  const processor = new KakouneKeyProcessor(buildKakouneCommands());
  const names: Record<string, string> = { "<esc>": "<Esc>" };
  for (const [key] of keys.matchAll(/<[^<>]+>|[^ ]/g)) {
    processor.handle(view.state.field(kakouneStateField).mode, names[key] ?? key.replace("<a-", "<A-"), view);
  }
}

// Some of these worked before the head of a forward selection was taken to be
// after the cursor. They guard that all keys agree on it.
describe("keys that extend, then other keys", () => {
  it.each([
    ["J;", "2.1,2.1"], ["Jj", "3.1,3.1"], ["Jgh", "2.1,2.1"], ["Ll", "1.3,1.3"], ["2Ggh", "2.1,2.1"], ["Gl;", "1.3,1.3"],
    ["llJKH", "1.3,1.2"], ["llHL", "1.3,1.3"], ["jHd", "1.4,1.4"], ["Je", "2.1,2.3"], ["Lfe", "1.2,1.3"], ["JHx", "1.1,1.4"],
    ["xJ", "1.1,2.4"], ["xJJ", "1.1,3.6"], ["xJK", "1.1,1.4"], ["jxK", "2.1,1.4"], ["jlKx", "2.4,1.1"], ["JC", "1.1,2.1 3.1,4.1"], ["llC", "1.3,1.3 2.3,2.3"]
  ])("%s", (keys, expected) => {
    const view = createView("one\ntwo\nthree\nfour\n");
    press(view, keys);
    expect(describeSelections(view)).toBe(expected);
  });

  it.each([
    ["JA", "one\ntwoX\nthree\n"], ["JI", "Xone\ntwo\nthree\n"], ["Jo", "one\ntwo\nX\nthree\n"], ["JO", "X\none\ntwo\nthree\n"],
    ["xo", "one\nX\ntwo\nthree\n"], ["xO", "X\none\ntwo\nthree\n"], ["Lc", "Xe\ntwo\nthree\n"]
  ])("%s, then typing", (keys, expected) => {
    const view = createView("one\ntwo\nthree\n");
    press(view, keys);
    type(view, "X");
    expect(view.state.doc.toString()).toBe(expected);
  });

  it("J and K tell whole lines from a cursor on an empty line", () => {
    for (const [keys, expected] of [["JJ", "1.1,3.1"], ["JK", "1.1,1.1"], ["xJJ", "1.1,3.4"], ["xJK", "1.1,1.4"]]) {
      const view = createView("one\n\ntwo\n");
      press(view, keys);
      expect(describeSelections(view)).toBe(expected);
    }
  });

  it.each([
    ["one\n\ntwo\n", "jbd", "\n\ntwo\n"], ["one\n  two\n", "jbd", "\n  two\n"], ["one\ntwo\n", "jbd", "\ntwo\n"],
    ["one\n\n\ntwo\n", "jjjbd", "\n\n\ntwo\n"], ["a one\n\ntwo\n", "jbbd", "one\n\ntwo\n"]
  ])("%j, %s: b at the start of a line keeps the character there", (doc, keys, expected) => {
    expect(run(doc, keys)).toBe(expected);
  });

  it.each([
    ["one two\n", "JKd", "ne two\n"], ["one two\n", "xJd", ""], ["one\ntwo\n", "jJKd", "wo\n"], ["one\ntwo\n", "5Jd", "wo\n"]
  ])("%j, %s: J stops at the last line", (doc, keys, expected) => {
    expect(run(doc, keys)).toBe(expected);
  });

  it.each([
    ["one\ntwo\nthree\n", "jxKJd", "one\nthree\n"], ["one\ntwo\nthree\n", "jjxKKJJd", "one\ntwo\n"],
    ["one\ntwo\nthree\n", "jjxKKd", "onehree\n"], ["one\ntwo\nthree\n", "jxKJJd", "one\n"]
  ])("%j, %s: whole lines stay whole when the cursor passes the anchor", (doc, keys, expected) => {
    expect(run(doc, keys)).toBe(expected);
  });

  it.each([
    ["gl<A-i>wd", "one \nthree\n"], ["gl<A-a>wd", "one \nthree\n"], ["glBd", "one \nthree\n"], ["gl<A-f>td", "one \nthree\n"],
    ["gld", "one tw\nthree\n"], ["gllgld", "one twothree\n"]
  ])("%s: gl goes to the last character, not to the line break", (keys, expected) => {
    expect(run("one two\nthree\n", keys)).toBe(expected);
  });

  it.each([
    ["j<A-O>", "3.1,3.1"], ["jl<A-O>", "3.2,3.2"], ["jx<A-O>", "3.1,3.4"], ["LJ<A-O>", "2.1,3.2"],
    ["j<A-o>", "2.1,2.1"], ["jx<A-o>", "2.1,2.4"], ["C<A-O>", "2.1,2.1 4.1,4.1"], ["C<A-o>", "1.1,1.1 3.1,3.1"]
  ])("%s: the selection stays on its text when an empty line is added", (keys, expected) => {
    const view = createView("one\ntwo\nthree\n");
    press(view, keys);
    expect(describeSelections(view)).toBe(expected);
  });

  it("& aligns where selections start, on whichever line their cursor is", () => {
    const view = createView("a one\nb\nccc two\n", EditorSelection.create([EditorSelection.range(2, 7), EditorSelection.range(12, 15)]));
    press(view, "&");
    expect(view.state.doc.toString()).toBe("a   one\nb\nccc two\n");
  });

  it("J does not take in the line break of a shorter line", () => {
    const view = createView("abcd\nef\n");
    press(view, "llJ");
    expect(describeSelections(view)).toBe("1.3,2.2");
  });

  it("copies selections only to lines that are long enough", () => {
    const view = createView("abcd\nef\n\nghij\n");
    press(view, "xC");
    expect(describeSelections(view)).toBe("1.1,1.5 4.1,4.5");
  });

  it("goes to the object around the last one when } is repeated", () => {
    const doc = "((ab) cd (ef) g) h i\n";
    for (const [keys, expected] of [["}b", "1.3,1.5"], ["}b}b", "1.3,1.16"], ["<A-}>b", "1.3,1.4"]]) {
      const view = createView(doc, { anchor: 2 });
      handle(view, keys);
      expect(describeSelections(view)).toBe(expected);
    }
  });

  // Random keys, with the text and the selections that Kakoune 2026.05.21 ends with.
  const cases = JSON.parse(readFileSync(join(__dirname, "kakoune-cases.json"), "utf8")) as string[][];
  it.each(cases)("%j, %s", (doc, keys, expected, selections) => {
    const view = createView(doc);
    handle(view, keys);
    expect(view.state.doc.toString()).toBe(expected);
    expect(describeSelections(view)).toBe(selections);
  });
});

describe("characters outside the basic plane", () => {
  it.each([
    ["ylR", "aab\n"], ["lyp", "a👍👍b\n"], ["ld", "ab\n"], ["lyP", "a👍👍b\n"], ["lL~", "a👍B\n"], ["llr.", "a👍.\n"], ["llhd", "ab\n"], ["Ld", "b\n"]
  ])("%s on a👍b", (keys, expected) => {
    expect(run("a👍b\n", keys)).toBe(expected);
  });

  it.each([["lc", "aXb"], ["la", "a👍Xb"], ["li", "aX👍b"]])("%s on a👍b, then typing", (keys, expected) => {
    const view = createView("a👍b");
    press(view, keys);
    type(view, "X");
    expect(view.state.doc.toString()).toBe(expected);
  });

  it("are not split by a vertical motion", () => {
    expect(run("abc\na👍c\n", "lljd")).toBe("abc\nac\n");
    expect(run("abc\n👍👍\n", "lCd")).toBe("ac\n👍\n");
    for (const keys of ["l<C-f>d", "l<C-d>d"]) expect(run(`abc\n${"👍👍\n".repeat(40)}`, keys)).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });
});

describe("objects around a selection", () => {
  it.each([["w", "ab (bar) c", 3, 8], ["w", "ab (bar) c", 2, 2], ["n", "ab 12 c", 5, 5]])(
    "<A-i>%s in %j selects nothing the cursor is not on",
    (key, doc, anchor, head) => {
      const view = createView(doc, { anchor, head });
      press(view, `<A-i>${key}`);
      expect(view.state.selection.main.toJSON()).toEqual({ anchor, head });
    }
  );

  it("look around its cursor, the last character of a forward selection", () => {
    const view = createView("x (c d) y", { anchor: 0, head: 4 });
    press(view, "<A-i>b");
    expect(selected(view)).toEqual(["c d"]);
    const outer = createView("x (c d) y", { anchor: 0, head: 4 });
    press(outer, "<A-a>b");
    expect(selected(outer)).toEqual(["(c d)"]);
  });

  // A guard: this worked before.
  it("select the word that e ended on", () => {
    const view = createView("one two three");
    press(view, "e<A-i>w");
    expect(selected(view)).toEqual(["one"]);
  });
});

describe("stored selections when the document changes", () => {
  const remote = (view: EditorView, from: number, to: number, insert = "") => view.dispatch({ changes: { from, to, insert } });

  it.each([["/", "searchSelection"], ["s", "selectSelection"], ["S", "splitSelection"]] as const)(
    "%s restores its selection after another edit",
    (key, field) => {
      const view = createView("0123456789 word", { anchor: 11, head: 15 });
      press(view, `${key}zz`);
      remote(view, 0, 11);
      expect(view.state.field(kakouneStateField)[field]).toEqual([{ anchor: 0, head: 4 }]);
      press(view, "<Esc>");
      expect(selected(view)).toEqual(["word"]);
    }
  );

  it.each([
    ["a forward selection", { anchor: 4, head: 8 }],
    ["a backward selection", { anchor: 8, head: 4 }]
  ])("does not take text inserted at an edge into %s", (_name, selection) => {
    const view = createView("one word two", selection);
    press(view, "/");
    remote(view, 8, 8, "THEIRS");
    remote(view, 4, 4, "THEIRS");
    press(view, "<Esc>");
    expect(selected(view)).toEqual(["word"]);
    expect(view.state.selection.main.head > view.state.selection.main.anchor).toBe(selection.head > selection.anchor);
  });

  it("leaves a cursor where another edit replaced the whole selection", () => {
    const view = createView("abcdefgh", { anchor: 2, head: 4 });
    press(view, "/");
    remote(view, 1, 5, "ZZ");
    press(view, "<Esc>");
    expect(view.state.selection.main.toJSON()).toEqual({ anchor: 1, head: 1 });
  });

  it("does not select the text that replaced the current selection", () => {
    const view = createView("abcdefgh", { anchor: 2, head: 4 });
    remote(view, 1, 5, "ZZ");
    expect(view.dom.querySelectorAll(".cm-kakoune-selection")).toHaveLength(0);
    press(view, "d");
    expect(view.state.doc.toString()).toBe("aZfgh");
  });

  it.each([["s.<Enter>d"], ["S[a-z]<Enter>d"], ["/HEI<Enter><C-o>d"]])("does not act on text that replaced the selection of a prompt: %s", keys => {
    const view = createView("abcdefgh foo", { anchor: 2, head: 4 });
    const [open, commit] = keys.split("<Enter>");
    press(view, open);
    remote(view, 1, 5, "THEIRS");
    press(view, `<Enter>${commit}`);
    // There is a cursor before it, on its first character.
    expect(view.state.doc.toString()).toBe("aHEIRSfgh foo");
  });

  it("does not pipe text that replaced the selection", () => {
    const onPipe = jest.fn(({ inputs }: { inputs: string[] }) => inputs.map(() => "MINE"));
    const view = new EditorView({
      state: EditorState.create({ doc: "abcdefgh foo", selection: { anchor: 2, head: 4 }, extensions: [kakoune({ onPipe })] }),
      parent: document.body
    });
    press(view, "|x");
    remote(view, 1, 5, "THEIRS");
    press(view, "<Enter>");
    expect(onPipe.mock.calls[0][0].inputs).toEqual([""]);
    expect(view.state.doc.toString()).toContain("THEIRS");
  });

  it("jumps back to where the text went", () => {
    const view = createView("one\ntwo\nthree", { anchor: 8, head: 13 });
    press(view, "gk");
    remote(view, 0, 8);
    press(view, "<C-o>");
    expect(selected(view)).toEqual(["three"]);
  });

  it("keeps the anchors that c left for a register insert", () => {
    const view = createView("one two", { anchor: 4, head: 7 });
    press(view, "c");
    remote(view, 0, 4);
    expect(view.state.field(kakouneStateField).replaceInsertAnchors).toEqual([0]);
    // Text that another edit inserts there goes before the anchor.
    remote(view, 0, 0, "THEIRS");
    expect(view.state.field(kakouneStateField).replaceInsertAnchors).toEqual([6]);
  });
});

describe("history limits", () => {
  it("keeps the last 100 selections", () => {
    const view = createView("x".repeat(300));
    for (let i = 0; i < 250; i++) view.dispatch({ selection: { anchor: i } });
    const { selectionHistory, selectionHistoryIndex } = view.state.field(kakouneStateField);
    expect(selectionHistory).toHaveLength(100);
    expect(selectionHistoryIndex).toBe(99);
    expect(selectionHistory[99]).toEqual([{ anchor: 249, head: 249 }]);
    press(view, "<A-u>");
    expect(view.state.selection.main.head).toBe(248);
    view.dispatch({ selection: { anchor: 7 } });
    expect(view.state.field(kakouneStateField).selectionHistory).toHaveLength(100);
  });

  it("keeps the last 100 jumps", () => {
    const view = createView("x\n".repeat(300));
    for (let i = 0; i < 150; i++) {
      view.dispatch({ selection: { anchor: i } });
      press(view, "gj");
    }
    const { jumpState } = view.state.field(kakouneStateField);
    expect(jumpState.entries).toHaveLength(100);
    press(view, "<C-o>");
    expect(view.state.selection.main.head).toBe(149);
  });
});

describe("a transaction filter that adds a change", () => {
  /** Adds `>` at `at`, in the text after the change, to the next transaction with a change or an effect. */
  function createFiltered(doc: string, selection: EditorSelection | { anchor: number; head?: number }) {
    const add = { at: -1 };
    const view = new EditorView({
      state: EditorState.create({
        doc,
        selection,
        extensions: [kakoune(), EditorState.transactionFilter.of(tr => {
          const { at } = add;
          if (at < 0 || !(tr.docChanged || tr.effects.length)) return tr;
          add.at = -1;
          return [tr, { changes: { from: at, insert: ">" }, sequential: true }];
        })]
      }),
      parent: document.body.appendChild(document.createElement("div"))
    });
    return { view, add };
  }

  const several = EditorSelection.create([EditorSelection.range(0, 2), EditorSelection.range(3, 5)]);

  it.each<[name: string, selection: EditorSelection | { anchor: number; head: number }, at: number, expected: string]>([
    ["before", { anchor: 3, head: 5 }, 0, ">ab cd ef"],
    ["after", { anchor: 3, head: 5 }, 5, "ab cd e>f"],
    ["before several", several, 0, ">ab cd ef"],
    ["between several", several, 1, "ab >cd ef"],
    ["after several", several, 3, "ab cd e>f"]
  ])("does not move where `<c-r>` inserts after `c`: %s", (_name, selection, at, expected) => {
    const { view, add } = createFiltered("ab cd ef", selection);
    add.at = at;
    const processor = new KakouneKeyProcessor(buildKakouneCommands());
    for (const key of ["c", "<C-r>", "\""]) processor.handle(view.state.field(kakouneStateField).mode, key, view);
    expect(view.state.doc.toString()).toBe(expected);
  });

  it("moves the positions of every effect that has some", () => {
    const { view, add } = createFiltered("ab cd ef", { anchor: 0 });
    const ranges = [{ anchor: 0, head: 1 }, { anchor: 5, head: 3 }];
    const moved = [{ anchor: 0, head: 1 }, { anchor: 6, head: 3 }];
    add.at = 4;
    view.dispatch({
      effects: [
        setKakouneSearchSelectionEffect.of(ranges),
        setKakouneSelectSelectionEffect.of(ranges),
        setKakouneSplitSelectionEffect.of(ranges),
        setKakouneReplaceInsertAnchorsEffect.of([3, 5]),
        setKakouneSelectionHistoryEffect.of({ history: [ranges], index: 0 }),
        setKakouneJumpStateEffect.of({ entries: [{ ranges, mainIndex: 1 }], currentIndex: 0 })
      ]
    });
    expect(view.state.doc.toString()).toBe("ab c>d ef");
    expect(view.state.field(kakouneStateField)).toMatchObject({
      searchSelection: moved,
      selectSelection: moved,
      splitSelection: moved,
      replaceInsertAnchors: [3, 6],
      selectionHistory: [moved],
      jumpState: { entries: [{ ranges: moved, mainIndex: 1 }], currentIndex: 0 }
    });
  });
});
