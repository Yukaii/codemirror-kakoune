import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { buildKakouneCommands, kakoune, KakouneKeyProcessor, kakouneStateField } from "../src";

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

  it("still deletes the whole last line, in either direction", () => {
    expect(run("one\ntwo", "xd", { anchor: 4 })).toBe("one");
    expect(run("one\ntwo", "x<A-;>d", { anchor: 4 })).toBe("one");
    expect(run("one\ntwo", "x<A-;><A-:>d", { anchor: 4 })).toBe("one");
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

  it.each(["r", ":", "\"", "Q", "+", ".", "V"])("r takes %s", char => {
    expect(run("abc", `r${char}`)).toBe(`${char}bc`);
  });

  it("r takes Space, Enter and Tab, and ignores keys without a character", () => {
    expect(run("abc", "r<Space>")).toBe(" bc");
    expect(run("abc", "r<Enter>")).toBe("\nbc");
    expect(run("abc", "r<Tab>")).toBe("\tbc");
    expect(run("abc", "r<Left>")).toBe("abc");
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
    ["<A-f>a", at(2, 5), "abcde"],
    ["<A-F>b", at(5), "bcdea"],
    ["<A-F>a", at(2, 5), "abc"],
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
    ["fwl", 5], ["fwh", 3], ["fw;", 4], ["w;", 3], ["el", 3], ["eh", 1],
    ["xj", 16], ["xk", 10], ["x;", 10], ["xl", 11], ["wgl", 10], ["xgh", 0]
  ])("%s starts from the last selected character", (keys, expected) => {
    const view = createView("one wo two\nthree\nfour\n");
    press(view, keys);
    expect(view.state.selection.main.toJSON()).toEqual({ anchor: expected, head: expected });
  });
});

describe("objects around a selection", () => {
  it("look around its cursor, the last character of a forward selection", () => {
    const view = createView("x (c d) y", { anchor: 0, head: 4 });
    press(view, "<A-i>b");
    expect(selected(view)).toEqual(["c d"]);
    const outer = createView("x (c d) y", { anchor: 0, head: 4 });
    press(outer, "<A-a>b");
    expect(selected(outer)).toEqual(["(c d)"]);
  });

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
