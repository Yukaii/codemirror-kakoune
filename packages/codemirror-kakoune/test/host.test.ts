import { history, redo, undo, undoDepth } from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";
import { EditorState, Prec, type Extension } from "@codemirror/state";
import { drawSelection, EditorView, keymap } from "@codemirror/view";
import { getKakouneState, kakoune, type KakouneOptions } from "../src";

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
    const view = createView("one\ntwo", {}, [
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
