import { history, redo, undo, undoDepth } from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";
import { Compartment, EditorSelection, EditorState, Prec, type Extension, type TransactionSpec } from "@codemirror/state";
import { drawSelection, EditorView, keymap } from "@codemirror/view";
import { buildKakouneCommands, getKakouneState, kakoune, KakouneKeyProcessor, setKakouneModeEffect, type KakouneOptions } from "../src";

// The extension inside an editor that has its own undo, drawing and keys.

function createView(doc: string, options: KakouneOptions = {}, extensions: Extension = []): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  return new EditorView({ state: EditorState.create({ doc, extensions: [extensions, kakoune(options)] }), parent });
}

// jsdom has no layout, which CodeMirror measures after a while.
Range.prototype.getClientRects = () => [] as unknown as DOMRectList;

const alt: Record<string, string> = { "<A-|>": "|" };
const named: Record<string, string> = { "<Esc>": "Escape", "<Enter>": "Enter", "<Down>": "ArrowDown", "<Del>": "Delete" };

/** Presses keys; returns whether each was taken from the browser. */
function press(view: EditorView, keys: string, init: KeyboardEventInit = {}): boolean[] {
  return [...keys.matchAll(/<\w+>|<A-.>|[^]/g)].map(([key]) => !view.contentDOM.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: named[key] ?? alt[key] ?? key, altKey: key in alt, bubbles: true, cancelable: true, ...init
    })
  ));
}

afterEach(() => {
  document.body.innerHTML = "";
});

describe("history of the host", () => {
  it("is what u and U use, with a count, and replaces the built-in one", () => {
    const calls: string[] = [];
    const view = createView("one two", {
      history: { undo: () => void calls.push("undo"), redo: () => calls.push("redo") < 5 }
    });
    press(view, "d2uU");
    expect(calls).toEqual(["undo", "undo", "redo"]);
    // No history() of its own.
    expect(undoDepth(view.state)).toBe(0);
    expect(view.state.doc.toString()).toBe("ne two");
    // Up to the first one that has nothing to do.
    press(view, "9U");
    expect(calls).toEqual(["undo", "undo", "redo", "redo", "redo"]);
  });

  it("can be CodeMirror's, configured by the host", () => {
    const view = createView("one two", { history: { undo, redo } }, history({ minDepth: 5 }));
    press(view, "du");
    expect(view.state.doc.toString()).toBe("one two");
    press(view, "U");
    expect(view.state.doc.toString()).toBe("ne two");
  });

  it("is CodeMirror's by default", () => {
    const view = createView("one two");
    press(view, "du");
    expect(view.state.doc.toString()).toBe("one two");
  });
});

describe("reconfiguring", () => {
  const callbacks: KakouneOptions = { onExecuteCommand: () => true };
  const reconfigured = (keys: string) => {
    const options = new Compartment();
    const parent = document.body.appendChild(document.createElement("div"));
    const view = new EditorView({ parent, state: EditorState.create({ doc: "one\ntwo", extensions: options.of(kakoune(callbacks)) }) });
    press(view, keys);
    view.dispatch({ effects: options.reconfigure(kakoune({ ...callbacks, drawSelection: false })) });
    return view;
  };

  it("keeps an open `:` prompt", () => {
    const view = reconfigured(":w");
    press(view, "d<Enter>");
    expect(view.state.doc.toString()).toBe("one\ntwo");
    press(view, "d");
    expect(view.state.doc.toString()).toBe("ne\ntwo");
  });

  it("keeps the first keys of a command", () => {
    const view = reconfigured("g");
    press(view, "l");
    expect(view.state.selection.main.head).toBe(2);
  });

  it("keeps undo steps in a history() outside it", () => {
    const options = new Compartment();
    const view = new EditorView({ state: EditorState.create({ doc: "one", extensions: [
      history(), options.of(kakoune({ history: { undo, redo } }))
    ] }) });
    press(view, "d");
    view.dispatch({ effects: options.reconfigure(kakoune({ history: { undo: v => undo(v), redo } })) });
    press(view, "u");
    expect(view.state.doc.toString()).toBe("one");
  });

  it("does not share them between editors with the same extension", () => {
    const extension = kakoune(callbacks);
    const [one, two] = [1, 2].map(() => new EditorView({ state: EditorState.create({ doc: "one", extensions: extension }) }));
    press(one, ":");
    press(two, "d");
    expect([one, two].map(view => view.state.doc.toString())).toEqual(["one", "ne"]);
  });
});

describe("drawSelection", () => {
  it("leaves the selection and the cursor to the host when false", () => {
    const view = createView("one two", { drawSelection: false }, drawSelection());
    press(view, "w");
    expect(view.state.selection.main.empty).toBe(false);
    expect(view.dom.querySelector(".cm-kakoune-selection")).toBeNull();
    expect(view.dom.classList.contains("cm-kakoune-drawn")).toBe(false);
    expect(view.dom.dataset.kakouneMode).toBe("select");
  });

  it("only changes the look of editors that use it", () => {
    const own = createView("one two", { drawSelection: false }, drawSelection());
    const drawn = createView("one two");
    press(own, "w");
    press(drawn, "w");
    expect(drawn.dom.querySelector(".cm-kakoune-selection")).not.toBeNull();
    const rules = Array.from(document.querySelectorAll("style"), style => style.textContent).join("\n");
    const hiding = rules.split("\n").filter(rule => /cm-selectionLayer.*display: none|kakoune-mode.*cm-cursor/.test(rule));
    for (const rule of hiding) expect(rule).toContain(":where(.cm-kakoune-drawn)");
  });
});

describe("indentation", () => {
  const indented = (doc: string, keys: string, ...extensions: Extension[]) => {
    const view = createView(doc, {}, extensions);
    press(view, keys);
    return view.state.doc.toString();
  };

  it("uses the editor's indentUnit", () => {
    expect(indented("a\n\nb", "%>")).toBe("  a\n\n  b");
    expect(indented("a", ">", indentUnit.of("    "))).toBe("    a");
    expect(indented("a", "2>", indentUnit.of("\t"))).toBe("\t\ta");
  });

  it("removes as much, whatever the line is indented with", () => {
    expect(indented("    a\n   b\n c\nd", "%<")).toBe("  a\n b\nc\nd");
    expect(indented("      a", "2<")).toBe("  a");
    expect(indented("\t\ta", "<", indentUnit.of("\t"))).toBe("\ta");
    expect(indented("    a", "<", indentUnit.of("\t"))).toBe("a");
    expect(indented("\ta", "<")).toBe("  a");
  });

  it("is spaces and tabs only", () => {
    for (const space of ["\u3000", "\u00a0"]) {
      expect(indented(`${space}${space}${space}段落`, "<")).toBe(`${space}${space}${space}段落`);
      expect(indented(`  ${space}段落`, "<")).toBe(`${space}段落`);
    }
  });
});

describe("open prompts", () => {
  it.each(["s", "S", "/", "|", ":"])("%s takes every key, before the host's bindings", prompt => {
    let open = false;
    const host = jest.fn(() => open);
    const view = createView("one\ntwo", { onPipe: ({ inputs }) => inputs, onExecuteCommand: () => true }, [
      Prec.high(keymap.of([{ any: host }])),
      keymap.of(["Mod-b", "ArrowDown", "Delete"].map(key => ({ key, run: host })))
    ]);
    press(view, prompt);
    host.mockClear();
    open = true;
    expect(press(view, "z<Down><Del>")).toEqual([true, true, true]);
    expect(press(view, "b", { ctrlKey: true })).toEqual([true]);
    expect(press(view, "<Enter>")).toEqual([true]); // on a pattern without matches
    expect(host).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe("one\ntwo");
  });

  it("%sz<ret> closes the prompt and keeps the document", () => {
    const newline = jest.fn(() => true);
    const view = createView("one two", {}, keymap.of([{ key: "Enter", run: newline }]));
    expect(press(view, "%sz<Enter>")).toEqual([true, true, true, true]);
    expect(newline).not.toHaveBeenCalled();
    expect(getKakouneState(view.state).selectPrompt).toBeNull();
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe("one two");
  });
});

describe("Alt+Shift+letter", () => {
  it("is not Alt+letter", () => {
    const view = createView("one two three");
    press(view, "ww");
    const { anchor, head } = view.state.selection.main;
    press(view, "u", { altKey: true, code: "KeyU" });
    expect(view.state.selection.main.head).not.toBe(head);
    press(view, "U", { altKey: true, shiftKey: true, code: "KeyU" });
    expect(view.state.selection.main).toMatchObject({ anchor, head });
  });
});

describe("commands the host has no callback for", () => {
  const error = (view: EditorView) => getKakouneState(view.state).commandError;

  it("| changes nothing and reports an error", () => {
    const view = createView("one two");
    expect(press(view, "%|sed s/one/1/<Enter>").every(Boolean)).toBe(true);
    expect(view.state.doc.toString()).toBe("one two");
    press(view, "|");
    expect(getKakouneState(view.state).pipePrompt).toBeNull();
    expect(error(view)).toBe("'|' is not available in this editor");
    press(view, "|", { altKey: true });
    expect(error(view)).toBe("'<a-|>' is not available in this editor");
    // The error is about that key only.
    press(view, "w");
    expect(error(view)).toBeNull();
  });

  it(": opens no prompt, so the next keys are not lost in it", () => {
    const view = createView("one two");
    press(view, ":");
    expect(error(view)).toBe("':' is not available in this editor");
    press(view, "wd");
    expect(view.state.doc.toString()).toBe("two");
    expect(error(view)).toBeNull();
    // It is still a character for keys that take one.
    press(view, "r:");
    expect(view.state.doc.toString()).toBe(":wo");
    expect(error(view)).toBeNull();
  });

  it("| ends the one command after <a-;>", () => {
    const view = createView("one two", { initialMode: "insert" });
    const processor = new KakouneKeyProcessor(buildKakouneCommands());
    for (const key of ["<A-;>", "|", "w"]) {
      processor.handle("insert", key, view);
    }
    expect(error(view)).toBe("'|' is not available in this editor");
    expect(view.state.doc.toString()).toBe("wone two");
  });

  it("| runs onPipe with any command, also `sed`", () => {
    const onPipe = jest.fn(({ inputs }: { inputs: string[] }) => inputs.map(text => text.toUpperCase()));
    const view = createView("one two", { onPipe });
    press(view, "w|sed s/one/1/<Enter>");
    expect(onPipe.mock.calls[0][0]).toMatchObject({ command: "sed s/one/1/", inputs: ["one "], mode: "pipe" });
    expect(view.state.doc.toString()).toBe("ONE two");
  });

  it("| takes a `<` in its command", () => {
    const onPipe = jest.fn(() => undefined);
    const view = createView("one two", { onPipe });
    press(view, "|a < b<Enter>");
    expect(onPipe).toHaveBeenCalledWith(expect.objectContaining({ command: "a < b" }), view);
  });

  it.each([
    ["onExecuteCommand", "w x"],
    ["onGotoFile", "e x"],
    ["onGotoBuffer", "b x"]
  ] as const)(": works with only %s", (name, command) => {
    const callback = jest.fn(() => true);
    const view = createView("one two", { [name]: callback });
    press(view, `:${command}<Enter>`);
    expect(callback).toHaveBeenCalledTimes(1);
    expect(error(view)).toBeNull();
    expect(view.state.doc.toString()).toBe("one two");
  });
});

describe("onPipe with a promise", () => {
  /** An editor that waits for the output of `|` on its first and second word. */
  const waiting = (keys = "|") => {
    let finish!: (output?: string[]) => void, fail!: (error: unknown) => void;
    const output = new Promise<string[] | undefined>((resolve, reject) => { finish = resolve; fail = reject; });
    const view = createView("one two three", { onPipe: () => output });
    view.dispatch({ selection: EditorSelection.create([EditorSelection.range(0, 3), EditorSelection.range(4, 7)]) });
    press(view, `${keys}x<Enter>`);
    const settled = () => new Promise(resolve => setTimeout(resolve));
    return {
      view,
      finish: (...texts: string[]) => (finish(texts), settled()),
      finishEmpty: () => (finish(), settled()),
      fail: (error: unknown) => (fail(error), settled()),
      error: () => getKakouneState(view.state).commandError
    };
  };

  it("replaces the selections, as one undo step", async () => {
    const { view, finish } = waiting();
    expect(view.state.doc.toString()).toBe("one two three");
    await finish("1", "2");
    expect(view.state.doc.toString()).toBe("1 2 three");
    press(view, "u");
    expect(view.state.doc.toString()).toBe("one two three");
  });

  it("follows the text when something else changes meanwhile", async () => {
    const { view, finish } = waiting();
    view.dispatch({ changes: [{ from: 0, insert: "zero " }, { from: 3, insert: "," }, { from: 8, to: 13, insert: "3" }] });
    view.dispatch({ selection: { anchor: 0 } });
    await finish("1", "2");
    expect(view.state.doc.toString()).toBe("zero 1, 2 3");
    expect(view.state.selection.main).toMatchObject({ anchor: 0, head: 0 });
  });

  it.each([[0, ">1 2 three"], [4, "1 >2 three"], [8, "1 2 >three"]])("follows a change that a filter adds at %d when it starts to wait", async (from, expected) => {
    const view = createView("one two three", { onPipe: ({ inputs }) => Promise.resolve(inputs.map((_, i) => String(i + 1))) },
      EditorState.transactionFilter.of(tr => (tr.effects.some(({ value }) => value?.id && value.ranges)
        ? [tr, { changes: { from, insert: ">" }, sequential: true }]
        : tr)));
    view.dispatch({ selection: EditorSelection.create([EditorSelection.range(0, 3), EditorSelection.range(4, 7)]) });
    press(view, "|x<Enter>");
    await new Promise(resolve => setTimeout(resolve));
    expect(view.state.doc.toString()).toBe(expected);
  });

  it("changes nothing when the selected text changed meanwhile", async () => {
    const { view, finish, error } = waiting();
    view.dispatch({ changes: { from: 5, to: 6, insert: "o" } });
    await finish("1", "2");
    expect(view.state.doc.toString()).toBe("one too three");
    expect(error()).toBe("'|' changed nothing: the selected text is no longer the same");
  });

  it("reports a rejection", async () => {
    for (const keys of ["|", "<A-|>"]) {
      const { view, fail, error } = waiting(keys);
      await fail(new Error("no shell"));
      expect(view.state.doc.toString()).toBe("one two three");
      expect(error()).toBe("no shell");
    }
  });

  it("changes nothing without output, for <a-|>, and in another document", async () => {
    const none = waiting();
    await none.finishEmpty();
    expect(none.view.state.doc.toString()).toBe("one two three");
    const pipeTo = waiting("<A-|>");
    await pipeTo.finish("1", "2");
    expect(pipeTo.view.state.doc.toString()).toBe("one two three");
    const other = waiting();
    other.view.setState(EditorState.create({ doc: "one two four", extensions: kakoune() }));
    await other.finish("1", "2");
    expect(other.view.state.doc.toString()).toBe("one two four");
    expect(other.error()).toBeNull();
  });
});

describe("input methods", () => {
  const compose = { changes: { from: 0, to: 4, insert: "你" }, userEvent: "input.type.compose" };
  /** What CodeMirror and the browser do for one step of a composition. */
  const step = async (view: EditorView, transaction: TransactionSpec) => {
    view.dispatch(transaction);
    view.contentDOM.dispatchEvent(new InputEvent("input", {
      inputType: "insertCompositionText", isComposing: true, bubbles: true
    }));
    await Promise.resolve();
  };

  it("insert nothing in select mode, however often", async () => {
    const view = createView("one two");
    press(view, "w");
    const ended = jest.fn();
    view.contentDOM.addEventListener("compositionend", ended);
    for (let i = 1; i <= 2; i++) {
      await step(view, { ...compose, userEvent: "input.type.compose.start" });
      await step(view, compose);
      // What Chrome does when the refused composition is cancelled.
      view.dispatch({ changes: { from: 0, to: 4 }, userEvent: "input.type" });
      expect(view.state.doc.toString()).toBe("one two");
      expect(view.state.selection.main).toMatchObject({ anchor: 0, head: 4 });
      // Chrome does not say so itself, and CodeMirror would ignore all keys.
      expect(ended).toHaveBeenCalledTimes(2 * i);
    }
  });

  const begin = (view: EditorView, type = "compositionstart") =>
    view.contentDOM.dispatchEvent(new CompositionEvent(type, { bubbles: true }));

  // CodeMirror deletes a selection of several lines when a composition begins.
  it.each(["x", "%", "J", "jx", "Cx"])("keep the lines selected by %s", async keys => {
    for (const type of ["compositionstart", "compositionupdate"]) {
      const view = createView("one\ntwo\nthree\n");
      press(view, keys);
      const { selection } = view.state;
      begin(view, type);
      expect(view.state.doc.toString()).toBe("one\ntwo\nthree\n");
      expect(view.state.selection.eq(selection)).toBe(true);
    }
  });

  it("replace selected lines in insert mode", () => {
    const view = createView("one\ntwo\nthree", { initialMode: "insert" });
    view.dispatch({ selection: { anchor: 0, head: 7 } });
    begin(view);
    expect(view.state.doc.toString()).toBe("\nthree");
  });

  it("leave a host's edits alone, whatever their user event", async () => {
    const view = createView("one\ntwo\nthree");
    press(view, "x");
    begin(view);
    await step(view, { ...compose, userEvent: "input.type.compose.start" });
    // Kakoune's own
    press(view, "d");
    expect(view.state.doc.toString()).toBe("two\nthree");
    view.dispatch({ changes: { from: 0, to: 4 }, userEvent: "input" });
    expect(view.state.doc.toString()).toBe("three");
  });

  it("change nothing when Chrome takes a refused one back", async () => {
    const view = createView("one\ntwo\n");
    press(view, "%");
    await step(view, { ...compose, userEvent: "input.type.compose.start" });
    view.contentDOM.dispatchEvent(new InputEvent("beforeinput", {
      inputType: "deleteContentBackward", bubbles: true, cancelable: true
    }));
    // What it leaves of the whole document isn't always empty.
    view.dispatch({ changes: { from: 0, to: 8, insert: " \n" }, userEvent: "input.type" });
    expect(view.state.doc.toString()).toBe("one\ntwo\n");
  });

  it("don't take Option with a dead key, but where it types an accent", () => {
    // Chrome on macOS: Option+i, u, n, e and ` begin an accented character.
    const dead = { key: "Dead", code: "KeyI", keyCode: 229 };
    const view = createView("one two three");
    press(view, "wl");
    expect(press(view, " ", { ...dead, altKey: true })).toEqual([true]);
    press(view, "wd");
    expect(view.state.doc.toString()).toBe("one  three");
    // é on a keyboard with such a key
    expect(press(view, " ", dead)).toEqual([false]);
    press(view, "i");
    expect(press(view, " ", { ...dead, altKey: true })).toEqual([false]);
  });

  it.each([":", "|", "/", "s", "S"])("insert nothing while the prompt of %s is open, whatever the mode", async prompt => {
    const view = createView("one two", { onPipe: () => undefined, onExecuteCommand: () => true });
    press(view, prompt);
    // A host can change the mode at any time.
    view.dispatch({ effects: setKakouneModeEffect.of("insert") });
    await step(view, compose);
    expect(view.state.doc.toString()).toBe("one two");
    press(view, "<Esc>");
    await step(view, compose);
    expect(view.state.doc.toString()).toBe("你two");
  });

  it("do not cost the keys after them", async () => {
    // jsdom looks like Safari to CodeMirror, which then ignores a key.
    const view = createView("one two");
    await step(view, compose);
    press(view, "d");
    press(view, "d");
    expect(view.state.doc.toString()).toBe("e two");
  });

  it("do not run the key they start with as a command", () => {
    const view = createView("one two");
    press(view, "w");
    expect(press(view, "d", { keyCode: 229 })).toEqual([false]);
    expect(view.state.doc.toString()).toBe("one two");
  });

  it("insert nothing while a prompt is open", async () => {
    const view = createView("one two");
    press(view, "/");
    await step(view, compose);
    expect(view.state.doc.toString()).toBe("one two");
    expect(getKakouneState(view.state).searchPrompt).toBe("");
  });

  it("insert text in insert mode", async () => {
    const view = createView("one two");
    const ended = jest.fn();
    view.contentDOM.addEventListener("compositionend", ended);
    press(view, "i");
    await step(view, compose);
    expect(view.state.doc.toString()).toBe("你two");
    expect(ended).not.toHaveBeenCalled();
  });

  it("leave other edits alone in select mode", () => {
    const view = createView("one two");
    view.dispatch({ changes: { from: 0, to: 3, insert: "won" }, userEvent: "input.type" });
    view.dispatch({ changes: { from: 3, to: 7 }, userEvent: "delete.selection" });
    expect(view.state.doc.toString()).toBe("won");
  });
});
