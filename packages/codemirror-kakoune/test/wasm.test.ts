import { EditorView } from "@codemirror/view";
import type { KakouneEngine, KakouneSessionEvent, SessionOptions } from "kakoune-wasm";

jest.mock("kakoune-wasm", () => ({
  KakouneEngine: class {},
  charKey: (ch: string) => ch,
  keyFromEvent: (e: KeyboardEvent) => (e.key === "Enter" ? "<ret>" : undefined),
  ...jest.requireActual("../../kakoune-wasm/src/faces"),
}));

import { history, redo, undo } from "@codemirror/commands";
import { Compartment, EditorSelection, EditorState, Prec, StateEffect, type Extension } from "@codemirror/state";
import { drawSelection } from "@codemirror/view";
import {
  kakouneInput,
  kakouneModeField,
  kakouneSelectionsField,
  kakouneWasm,
  type KakouneWasmOptions,
} from "../src/wasm";

interface MockSession {
  options: SessionOptions;
  exec: jest.Mock;
  replace: jest.Mock;
  paste: jest.Mock;
  emit: (event: KakouneSessionEvent) => void;
  keys: jest.Mock;
  select: jest.Mock;
  close: jest.Mock;
}

function createMockEngine() {
  const sessions: MockSession[] = [];
  const engine = {
    shellBusy: false,
    onShellBusy: () => () => {},
    open(options: SessionOptions) {
      const session = {
        options,
        isClosed: false,
        keys: jest.fn(),
        paste: jest.fn(),
        resize: jest.fn(),
        replace: jest.fn(),
        select: jest.fn(),
        exec: jest.fn(),
        close: jest.fn(),
        emit: (event: KakouneSessionEvent) => options.onEvent(event),
      };
      sessions.push(session);
      return session;
    },
  };
  return { engine: engine as unknown as KakouneEngine, sessions };
}

function createView(doc: string, options: Omit<KakouneWasmOptions, "engine">, extensions: Extension = []) {
  const mock = createMockEngine();
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({ doc, parent, extensions: [kakouneWasm({ engine: mock.engine, ...options }), extensions] });
  return { view, session: mock.sessions[0] };
}

const face = { fg: "default", bg: "default", attributes: [] };
const drawStatus: KakouneSessionEvent["ui"] = {
  method: "draw_status",
  params: [
    [{ face, contents: ":" }],
    [{ face, contents: "ec" }],
    2,
    [{ face, contents: "notes.md 1:1 3 sels - prompt" }],
    face,
  ],
};

function rect(r: Partial<DOMRect>): DOMRect {
  return { x: 0, y: 0, top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0, toJSON: () => ({}), ...r } as DOMRect;
}

/** Makes `width: 100ch` probes measure `ch` pixels per ch; other elements keep jsdom's empty rect. */
function stubCh(ch: number) {
  const original = HTMLElement.prototype.getBoundingClientRect;
  return jest.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.style.width === "100ch" ? rect({ width: ch * 100 }) : original.call(this);
  });
}

afterEach(() => {
  document.body.innerHTML = "";
  jest.restoreAllMocks();
});

describe("kakouneWasm (CodeMirror 6) status line", () => {
  it("draws the status line in the editor by default", () => {
    const { view, session } = createView("hello", {});
    session.emit({ ui: drawStatus });
    expect(view.dom.querySelector(".cm-kakoune-status-left")?.textContent).toBe(":ec");
    expect(view.dom.querySelector(".cm-kakoune-status-right")?.textContent).toBe("notes.md 1:1 3 sels - prompt");
    view.destroy();
  });

  it("mounts the status line in statusParent and keeps menus in the editor", () => {
    const bar = document.createElement("div");
    document.body.append(bar);
    const { view, session } = createView("hello", { statusParent: bar });

    session.emit({ ui: drawStatus });

    expect(bar.querySelector(".cm-kakoune-status.cm-kakoune-status-detached")).not.toBeNull();
    expect(bar.querySelector(".cm-kakoune-status-left")?.textContent).toBe(":ec");
    expect(view.dom.querySelector(".cm-kakoune-status")).toBeNull();
    expect(view.dom.querySelector(".cm-kakoune-prompt-menu")).not.toBeNull();
    expect(view.dom.querySelector(".cm-kakoune-info")).not.toBeNull();
    expect(document.head.querySelector("style[data-kakoune-wasm-status]")).not.toBeNull();

    view.destroy();
    expect(bar.querySelector(".cm-kakoune-status")).toBeNull();
  });

  it("hands draw_status to renderStatus instead of drawing it", () => {
    const renderStatus = jest.fn();
    const { view, session } = createView("hello", { renderStatus });

    session.emit({ ui: drawStatus });

    expect(renderStatus).toHaveBeenCalledTimes(1);
    const [status, target] = renderStatus.mock.calls[0];
    expect(target).toBe(view);
    expect(status.left.textContent).toBe(":ec");
    expect(status.right.textContent).toBe("notes.md 1:1 3 sels - prompt");
    expect(status.cursorPos).toBe(2);
    expect(status.modeLine).toEqual(drawStatus!.params[3]);
    expect(document.querySelector(".cm-kakoune-status")).toBeNull();
    expect(view.dom.querySelector(".cm-kakoune-prompt-menu")).not.toBeNull();

    view.destroy();
  });
});

describe("kakouneWasm (CodeMirror 6) selections and mode", () => {
  it("reports Kakoune's selections after the state is updated", () => {
    const seen: number[] = [];
    let view!: EditorView;
    const onSelectionChange = jest.fn(() => seen.push(view.state.field(kakouneSelectionsField).ranges.length));
    const onModeChange = jest.fn(() => seen.push(view.state.field(kakouneModeField) === "insert" ? 1 : 0));
    const created = createView("abc", { onSelectionChange, onModeChange });
    view = created.view;

    // `%s.<ret>`: one selection per character, each touching the next.
    const selections = { main: 2, ranges: [[0, 0, 0, 0], [0, 1, 0, 1], [0, 2, 0, 2]] as [number, number, number, number][] };
    created.session.emit({ selections, mode: "insert" });

    expect(onSelectionChange).toHaveBeenCalledWith(selections, view);
    expect(onModeChange).toHaveBeenCalledWith("insert", view);
    expect(seen).toEqual([3, 1]);
    expect(view.state.field(kakouneSelectionsField)).toEqual(selections);
    expect(view.state.selection.ranges).toHaveLength(3);
    expect(view.state.selection.mainIndex).toBe(2);
    expect(created.session.select).not.toHaveBeenCalled();

    view.destroy();
  });
});

describe("kakouneWasm (CodeMirror 6) UI surfaces", () => {
  const line = (contents: string) => [{ face, contents }];
  const infoShow = (style: string): KakouneSessionEvent["ui"] => ({
    method: "info_show",
    params: [line("Title"), [line("Body")], { line: 0, column: 0 }, face, style],
  });

  it("lets the host theme default-colored surfaces through CSS variables", () => {
    const { view, session } = createView("hello", {});
    session.emit({ ui: drawStatus });
    session.emit({ ui: infoShow("modal") });

    for (const cls of ["cm-kakoune-status", "cm-kakoune-info"]) {
      const surface = view.dom.querySelector<HTMLElement>(`.${cls}`)!;
      expect(surface.style.background).toBe("var(--kak-face-bg, transparent)");
      expect(surface.style.color).toBe("var(--kak-face-fg, inherit)");
    }
    // Text inside a surface shows the surface's colors instead of painting them again.
    expect(view.dom.querySelector<HTMLElement>(".cm-kakoune-info span")!.style.background).toBe("transparent");
    view.destroy();
  });

  it("places prompt and modal info boxes above the panel's real top edge", () => {
    const { view, session } = createView("hello", {});
    // A host status bar below Kakoune's panel, inside the editor.
    const bar = document.createElement("div");
    view.dom.append(bar);
    const panel = view.dom.querySelector<HTMLElement>(".cm-kakoune-panel")!;
    jest.spyOn(view.dom, "getBoundingClientRect").mockReturnValue(rect({ top: 0, bottom: 400 }));
    jest.spyOn(panel, "getBoundingClientRect").mockReturnValue(rect({ top: 345, bottom: 375 }));

    session.emit({ ui: infoShow("prompt") });

    expect(view.dom.querySelector<HTMLElement>(".cm-kakoune-info")!.style.bottom).toBe("55px");
    view.destroy();
  });

  it("lays out the prompt menu with the menu's own character width", () => {
    const { view, session } = createView("hello", {});
    Object.defineProperty(view.dom, "clientWidth", { configurable: true, value: 700 });
    stubCh(10);

    const items = Array.from({ length: 30 }, (_, i) => line(`cmd${i % 10}`));
    session.emit({ ui: { method: "menu_show", params: [items, { line: 0, column: 0 }, face, face, "prompt"] } });

    // Items are 4 chars + 2: 700px / (10px * 6) = 11 columns.
    expect(view.dom.querySelector<HTMLElement>(".cm-kakoune-prompt-menu")!.style.gridTemplateColumns).toBe("repeat(11, 6ch)");
    view.destroy();
  });
});

describe("kakouneWasm (CodeMirror 6) key precedence", () => {
  const enter = () => new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
  const cmdS = () => new KeyboardEvent("keydown", { key: "s", metaKey: true, bubbles: true, cancelable: true });

  function setup(base: Extension[]) {
    const mock = createMockEngine();
    const hostKeys = jest.fn(() => true);
    const parent = document.createElement("div");
    document.body.append(parent);
    const view = new EditorView({
      doc: "hello",
      parent,
      extensions: [...base, Prec.highest(EditorView.domEventHandlers({ keydown: hostKeys }))],
    });
    // Like a host that loads Kakoune later, after its own config.
    view.dispatch({ effects: StateEffect.appendConfig.of(kakouneWasm({ engine: mock.engine })) });
    return { view, hostKeys, session: mock.sessions[0] };
  }

  it("runs a host's earlier Prec.highest handler first (the pitfall)", () => {
    const { view, hostKeys, session } = setup([]);
    view.contentDOM.dispatchEvent(enter());
    expect(hostKeys).toHaveBeenCalled();
    expect(session.keys).not.toHaveBeenCalled();
    view.destroy();
  });

  it("gives Kakoune the keys first with kakouneInput() in the base config", () => {
    const { view, hostKeys, session } = setup([kakouneInput()]);

    view.contentDOM.dispatchEvent(enter());
    expect(session.keys).toHaveBeenCalledTimes(1);
    expect(session.keys).toHaveBeenCalledWith("<ret>");
    expect(hostKeys).not.toHaveBeenCalled();

    // A key Kakoune leaves still reaches the host.
    view.contentDOM.dispatchEvent(cmdS());
    expect(hostKeys).toHaveBeenCalledTimes(1);
    view.destroy();
  });

  it("leaves every key to the host while no Kakoune session is active", () => {
    const hostKeys = jest.fn(() => true);
    const parent = document.createElement("div");
    document.body.append(parent);
    const view = new EditorView({
      doc: "hello",
      parent,
      extensions: [kakouneInput(), Prec.highest(EditorView.domEventHandlers({ keydown: hostKeys }))],
    });
    view.contentDOM.dispatchEvent(enter());
    expect(hostKeys).toHaveBeenCalledTimes(1);
    view.destroy();
  });
});

describe("kakouneWasm (CodeMirror 6) history of the host", () => {
  const cursor = (col: number) => ({ main: 0, ranges: [[0, col, 0, col]] as [number, number, number, number][] });

  it("leaves undo to Kakoune by default", () => {
    const { view, session } = createView("abc", {});
    expect(session.options.onUndo).toBeUndefined();
    view.destroy();
  });

  it("undoes with the host's history, and sends the result to Kakoune", () => {
    const { view, session } = createView("abc", { history: { undo, redo } }, history());
    session.emit({ changes: [[0, 1, "bc\n"]], selections: cursor(0) });

    expect(session.options.onUndo!("undo")).toBe(true);
    expect(view.state.doc.toString()).toBe("abc");
    expect(session.replace).toHaveBeenCalledWith(0, 0, 0, 0, "a");
    expect(session.options.onUndo!("undo")).toBe(false);
    expect(session.options.onUndo!("redo")).toBe(true);
    expect(view.state.doc.toString()).toBe("bc");
    view.destroy();
  });

  it("makes each command and each insertion one step", () => {
    const { view, session } = createView("abcdef", { history: { undo, redo } }, history());
    const steps = () => {
      const docs = [];
      while (undo(view)) docs.push(view.state.doc.toString());
      return docs;
    };
    session.emit({ changes: [[0, 1, "bcdef\n"]], selections: cursor(0) });
    session.emit({ changes: [[0, 1, "cdef\n"]], selections: cursor(0) });
    // `cxy<esc>`, the last character in one go with the <esc>, then `d`.
    session.emit({ changes: [[0, 1, "def\n"]], mode: "insert" });
    session.emit({ changes: [[0, 1, "xdef\n"]], selections: cursor(1) });
    session.emit({ changes: [[0, 1, "xydef\n"]], selections: cursor(2), mode: "normal" });
    session.emit({ changes: [[0, 1, "xyef\n"]] });
    expect(steps()).toEqual(["xydef", "cdef", "bcdef", "abcdef"]);
    view.destroy();
  });
});

describe("kakouneWasm (CodeMirror 6) commands", () => {
  it("refuses commands that leave the buffer when there is no onCommand", () => {
    const { view, session } = createView("abc", {});
    expect(session.options.onCommand!({ name: "quit", force: false, args: [] })).toBe(false);
    view.destroy();
  });

  it("hands them to onCommand", () => {
    const onCommand = jest.fn((command) => command.name === "write");
    const { view, session } = createView("abc", { onCommand });
    const write = { name: "write" as const, force: false, args: ["x.md"] };
    expect(session.options.onCommand!(write)).toBe(true);
    expect(onCommand).toHaveBeenCalledWith(write, view);
    expect(session.options.onCommand!({ name: "edit", force: false, args: [] })).toBe(false);
    view.destroy();
  });
});

describe("kakouneWasm (CodeMirror 6) edits the document does not take", () => {
  const deleteAll: KakouneSessionEvent = { changes: [[0, 1, "\n"]], selections: { main: 0, ranges: [[0, 0, 0, 0]] } };

  it("puts the text back in Kakoune when a filter drops a change", () => {
    const { view, session } = createView("one two", {}, EditorState.changeFilter.of(() => false));
    session.emit(deleteAll);
    expect(view.state.doc.toString()).toBe("one two");
    expect(session.replace.mock.calls).toEqual([[0, 0, 0, 0, "one two"]]);
    expect(session.select).toHaveBeenCalledTimes(1);
    view.destroy();
  });

  it("sends only what differs when a filter protects a part of the document", () => {
    const { view, session } = createView("one two", {}, EditorState.changeFilter.of(() => [0, 4]));
    session.emit(deleteAll);
    expect(view.state.doc.toString()).toBe("one ");
    expect(session.replace.mock.calls).toEqual([[0, 0, 0, 0, "one "]]);
    view.destroy();
  });

  it("follows a filter that adds to a change", () => {
    const { view, session } = createView("a😀b", {}, EditorState.transactionFilter.of((tr) =>
      tr.docChanged ? [tr, { changes: { from: 1, to: 3, insert: "😁" }, sequential: true }] : tr));
    session.emit({ changes: [[0, 1, "a😀bc\n"]] });
    expect(view.state.doc.toString()).toBe("a😁bc");
    // Whole characters: these emoji have the same first UTF-16 half.
    expect(session.replace.mock.calls).toEqual([[0, 1, 0, 3, "😁"]]);
    view.destroy();
  });

  it("keeps Kakoune's mode when a filter drops the transaction", () => {
    const { view, session } = createView("one", {}, EditorState.transactionFilter.of((tr) => (tr.docChanged ? [] : tr)));
    session.emit({ ...deleteAll, mode: "insert" });
    expect(view.state.field(kakouneModeField)).toBe("insert");
    view.destroy();
  });

  it("sends an edit once when all is well", () => {
    const { view, session } = createView("one", {});
    session.emit({ changes: [[0, 1, "ne\n"]] });
    expect(session.replace).not.toHaveBeenCalled();
    view.dispatch({ changes: [{ from: 0, insert: "x" }, { from: 2, insert: "y" }] });
    expect(session.replace.mock.calls).toEqual([[0, 2, 0, 2, "y"], [0, 0, 0, 0, "x"]]);
    view.destroy();
  });
});

describe("kakouneWasm (CodeMirror 6) read-only editors", () => {
  const readonly = (session: MockSession) => session.exec.mock.calls.map(([command]) => command.replace("set-option buffer readonly ", ""));

  it("follows the editor's readOnly, wherever it is in the config", () => {
    const compartment = new Compartment();
    const { view, session } = createView("one", {}, compartment.of(EditorState.readOnly.of(true)));
    expect(view.state.readOnly).toBe(true);
    expect(readonly(session)).toEqual(["true"]);
    view.dispatch({ effects: compartment.reconfigure([]) });
    expect(readonly(session)).toEqual(["true", "false"]);
    view.destroy();
  });

  it("still sends the host's edits to Kakoune", () => {
    const { view, session } = createView("one", {}, EditorState.readOnly.of(true));
    session.exec.mockClear();
    view.dispatch({ changes: { from: 0, insert: "x" } });
    expect(readonly(session)).toEqual(["false", "true"]);
    const [off, on] = session.exec.mock.invocationCallOrder;
    const [edit] = session.replace.mock.invocationCallOrder;
    expect(off < edit && edit < on).toBe(true);
    view.destroy();
  });
});

describe("kakouneWasm (CodeMirror 6) selection drawing", () => {
  const selections = { main: 0, ranges: [[0, 0, 0, 3]] as [number, number, number, number][] };

  it("can be left to the host", () => {
    const { view, session } = createView("one two", { drawSelection: false }, drawSelection());
    session.emit({ selections });
    expect(view.state.selection.main).toMatchObject({ anchor: 0, head: 4 });
    expect(view.dom.querySelector(".cm-kakoune-cursor, .cm-kakoune-selection")).toBeNull();
    expect(view.dom.classList.contains("cm-kakoune-drawn")).toBe(false);
    view.destroy();
  });

  it("gives CodeMirror a caret in insert mode, and still shows Kakoune's selection", () => {
    const { view, session } = createView("one two", {});
    session.emit({ selections: { main: 0, ranges: [[0, 3, 0, 0]] } });
    session.emit({ mode: "insert" });
    expect(view.state.selection.main).toMatchObject({ anchor: 0, head: 0 });
    expect(view.dom.querySelector(".cm-kakoune-selection")!.textContent).toBe("one ");
    session.emit({ mode: "normal" });
    expect(view.state.selection.main).toMatchObject({ anchor: 4, head: 0 });
    view.destroy();
  });

  it("keeps text selected with the mouse in insert mode", () => {
    const { view, session } = createView("one two", {});
    session.emit({ mode: "insert" });
    view.dispatch({ selection: EditorSelection.single(0, 3) });
    expect(session.select).toHaveBeenCalledWith([[0, 0, 0, 2]], 0);
    session.emit({ selections: { main: 0, ranges: [[0, 0, 0, 2]] } });
    expect(view.state.selection.main).toMatchObject({ anchor: 0, head: 3 });
    view.destroy();
  });
});

describe("kakouneWasm (CodeMirror 6) input methods", () => {
  const compose = { changes: { from: 0, to: 3, insert: "你" }, userEvent: "input.type.compose" };

  it("takes composed text in insert mode only", () => {
    const { view, session } = createView("one", {});
    view.dispatch(compose);
    expect(view.state.doc.toString()).toBe("one");
    // What Chrome does when the refused composition is cancelled.
    view.dispatch({ changes: { from: 0, to: 3 }, userEvent: "input.type" });
    expect(view.state.doc.toString()).toBe("one");
    // A spelling correction is not a composition.
    view.dispatch({ changes: { from: 0, to: 3, insert: "won" }, userEvent: "input.type" });
    expect(view.state.doc.toString()).toBe("won");

    session.emit({ mode: "insert" });
    view.dispatch(compose);
    expect(view.state.doc.toString()).toBe("你");
    view.destroy();
  });

  it("ends a refused composition, and does not run its text as commands", async () => {
    const { view, session } = createView("one", {});
    const ended = jest.fn();
    view.contentDOM.addEventListener("compositionend", ended);
    const input = (type: string, init: InputEventInit) =>
      view.contentDOM.dispatchEvent(new InputEvent(type, { bubbles: true, cancelable: true, ...init }));
    input("input", { inputType: "insertCompositionText", data: "wo", isComposing: true });
    await Promise.resolve();
    expect(ended).toHaveBeenCalledTimes(1);
    expect(input("beforeinput", { inputType: "insertText", data: "wo" })).toBe(false);
    expect(session.keys).not.toHaveBeenCalled();

    // CodeMirror ignores a key right after a composition in Safari, which jsdom resembles.
    await new Promise((resolve) => setTimeout(resolve, 110));
    view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "d", bubbles: true, cancelable: true }));
    input("beforeinput", { inputType: "insertText", data: "w" });
    expect(session.keys.mock.calls).toEqual([["d"], ["w"]]);
    view.destroy();
  });

  it("composes in a field of the prompt, which has the focus while it is open", () => {
    const { view, session } = createView("one", {});
    const field = view.dom.querySelector<HTMLTextAreaElement>(".cm-kakoune-prompt-input")!;
    jest.spyOn(document, "hasFocus").mockReturnValue(true);
    view.focus();
    session.emit({ mode: "prompt" });
    expect(document.activeElement).toBe(field);

    field.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }));
    field.value = "你<";
    const end = new Event("compositionend");
    field.dispatchEvent(Object.assign(end, { data: "你<" }));
    expect(session.keys.mock.calls).toEqual([["a"], ["你", "<"]]);
    expect(field.value).toBe("");

    session.emit({ mode: "normal" });
    expect(document.activeElement).toBe(view.contentDOM);
    view.destroy();
  });

  it("does not take the focus from another element for a prompt", () => {
    const { view, session } = createView("one", {});
    const other = document.createElement("input");
    document.body.append(other);
    other.focus();
    session.emit({ mode: "prompt" });
    expect(document.activeElement).toBe(other);
    session.emit({ mode: "normal" });
    expect(document.activeElement).toBe(other);
    view.destroy();
  });
});
