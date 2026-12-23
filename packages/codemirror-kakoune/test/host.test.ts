import { history, redo, undo, undoDepth } from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";
import { EditorState, Prec, type Extension, type TransactionSpec } from "@codemirror/state";
import { drawSelection, EditorView, keymap } from "@codemirror/view";
import { buildKakouneCommands, getKakouneState, kakoune, KakouneKeyProcessor, type KakouneOptions } from "../src";

// The extension inside an editor that has its own undo, drawing and keys.

function createView(doc: string, options: KakouneOptions = {}, extensions: Extension = []): EditorView {
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  return new EditorView({ state: EditorState.create({ doc, extensions: [extensions, kakoune(options)] }), parent });
}

const named: Record<string, string> = { "<Esc>": "Escape", "<Enter>": "Enter", "<Down>": "ArrowDown", "<Del>": "Delete" };

/** Presses keys; returns whether each was taken from the browser. */
function press(view: EditorView, keys: string, init: KeyboardEventInit = {}): boolean[] {
  return [...keys.matchAll(/<\w+>|[^]/g)].map(([key]) => !view.contentDOM.dispatchEvent(
    new KeyboardEvent("keydown", { key: named[key] ?? key, bubbles: true, cancelable: true, ...init })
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
