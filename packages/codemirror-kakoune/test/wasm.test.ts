import { EditorView } from "@codemirror/view";
import type { KakouneEngine, KakouneSessionEvent, SessionOptions } from "kakoune-wasm";

jest.mock("kakoune-wasm", () => ({
  KakouneEngine: class {},
  charKey: (ch: string) => ch,
  keyFromEvent: (e: KeyboardEvent) => (e.key === "Enter" ? "<ret>" : undefined),
  ...jest.requireActual("../../kakoune-wasm/src/faces"),
}));

import { history, redo, undo } from "@codemirror/commands";
import { Compartment, EditorSelection, EditorState, Prec, StateEffect, Text, type Extension } from "@codemirror/state";
import { drawSelection, keymap } from "@codemirror/view";
import {
  joinKakouneInsertion,
  kakouneInput,
  kakouneModeField,
  kakouneSelectionsField,
  kakouneSync,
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

  it("does not split an insertion at a pause", () => {
    const { view, session } = createView("one", { history: { undo, redo } }, history());
    const now = jest.spyOn(Date, "now");
    const time = Date.now();
    session.emit({ mode: "insert", selections: cursor(0) });
    session.emit({ changes: [[0, 1, "hone\n"]], selections: cursor(1) });
    now.mockReturnValue(time + 5000);
    session.emit({ changes: [[0, 1, "heone\n"]], selections: cursor(2) });
    now.mockReturnValue(time + 5600);
    session.emit({ changes: [[0, 1, "heyone\n"]], selections: cursor(3) });
    session.emit({ mode: "normal", selections: cursor(3) });
    // Not a part of it any more, even though it comes right after and touches it.
    view.dispatch({ changes: { from: 3, insert: "!" } });
    undo(view);
    expect(view.state.doc.toString()).toBe("heyone");
    undo(view);
    expect(view.state.doc.toString()).toBe("one");
    view.destroy();
  });

  it("does not split an insertion at a cursor movement, with joinKakouneInsertion", () => {
    const { view, session } = createView("one", { history: { undo, redo } }, history({ joinToEvent: joinKakouneInsertion }));
    session.emit({ changes: [[0, 1, "ne\n"]], selections: cursor(0) });
    session.emit({ mode: "insert" });
    session.emit({ changes: [[0, 1, "ane\n"]], selections: cursor(1) });
    session.emit({ selections: cursor(3) }); // <right><right>
    session.emit({ changes: [[0, 1, "aneb\n"]], selections: cursor(4) });
    session.emit({ mode: "normal" });
    session.emit({ changes: [[0, 1, "neb\n"]], selections: cursor(0) });
    const docs = [];
    while (undo(view)) docs.push(view.state.doc.toString());
    expect(docs).toEqual(["aneb", "ne", "one"]);
    // The host's own edits are joined as before.
    view.dispatch({ changes: { from: 0, insert: "x" } });
    view.dispatch({ changes: { from: 4, insert: "y" } });
    undo(view);
    expect(view.state.doc.toString()).toBe("xone");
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

  it("goes on with a new session from the document when Kakoune's client is gone", async () => {
    const mock = createMockEngine();
    const view = new EditorView({ doc: "one", extensions: kakouneWasm({ engine: mock.engine }) });
    view.dispatch({ changes: { from: 0, insert: "x" }, selection: { anchor: 2 } });
    mock.sessions[0].emit({ exit: 0 });
    await Promise.resolve();
    expect(mock.sessions).toHaveLength(2);
    expect(mock.sessions[1].options.text).toBe("xone");
    expect(mock.sessions[1].select).toHaveBeenCalledWith([[0, 2, 0, 2]], 0);
    // Unless the host has destroyed the editor, e.g. for `:q`.
    mock.sessions[1].emit({ exit: 0 });
    view.destroy();
    await Promise.resolve();
    expect(mock.sessions).toHaveLength(2);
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

  it("takes a host's edit before Kakoune has answered a dropped one", () => {
    let insert = true;
    const { view, session } = createView("abc", {
      onSelectionChange: (_selections, view) => {
        if (insert) view.dispatch({ changes: { from: 0, insert: "x" } });
        insert = false;
      },
    }, EditorState.changeFilter.of((tr) => !!tr.annotation(kakouneSync) === false));
    session.emit({ changes: [[0, 1, "abcdef\n"]], selections: { main: 0, ranges: [[0, 6, 0, 6]] } });
    expect(view.state.doc.toString()).toBe("xabc");
    expect(session.replace.mock.calls).toEqual([[0, 3, 0, 6, ""], [0, 0, 0, 0, "x"]]);
    view.destroy();
  });

  it("sends the selection that a listener sets in response to an edit", () => {
    const { view, session } = createView("one two", {}, EditorView.updateListener.of((update) => {
      if (update.docChanged) update.view.dispatch({ selection: { anchor: 4 } });
    }));
    session.emit({ changes: [[0, 1, "ne two\n"]], selections: { main: 0, ranges: [[0, 0, 0, 0]] } });
    expect(view.state.selection.main.head).toBe(4);
    expect(session.select.mock.calls).toEqual([[[[0, 4, 0, 4]], 0]]);
    view.destroy();
  });

  it("turns a carriage return from Kakoune into a line break, in Kakoune too", () => {
    const { view, session } = createView("end", {});
    session.emit({ changes: [[0, 1, "one\r\n"], [1, 0, "t\rwo\r\n"], [1, 0, "end\n"]], selections: { main: 0, ranges: [[1, 2, 2, 0]] } });
    expect(view.state.doc.toString()).toBe("one\nt\nwo\nend");
    // "wo\r\n" of Kakoune's second line and "e" of the third.
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe("wo\ne");
    expect(session.replace.mock.calls).toEqual([[0, 3, 1, 5, "\nt\nwo"]]);
    expect(session.select).toHaveBeenCalledTimes(1);
    view.destroy();
  });

  it("keeps carriage returns when only \\n is a line break", () => {
    const { view, session } = createView("", {}, EditorState.lineSeparator.of("\n"));
    session.emit({ changes: [[0, 1, "a\rb\n"]] });
    expect(view.state.doc.eq(Text.of(["a\rb"]))).toBe(true);
    expect(session.replace).not.toHaveBeenCalled();
    view.destroy();
  });

  it("pastes line breaks the way CodeMirror does", () => {
    const { view, session } = createView("end", {});
    const paste = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), {
      clipboardData: { getData: () => "one\r\ntwo\rthree\n" },
    });
    view.contentDOM.dispatchEvent(paste);
    expect(session.paste).toHaveBeenCalledWith("one\ntwo\nthree\n");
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

  it("notices when an edit of Kakoune's makes the document read-only", () => {
    const { view, session } = createView("abcde", {}, EditorState.readOnly.compute(["doc"], (state) => state.doc.length < 5));
    session.emit({ changes: [[0, 1, "bcde\n"]] });
    expect(readonly(session)).toEqual(["true"]);
    view.destroy();

    const compartment = new Compartment();
    const lock = EditorView.updateListener.of((update) => {
      if (update.docChanged) update.view.dispatch({ effects: compartment.reconfigure(EditorState.readOnly.of(true)) });
    });
    const second = createView("abcde", {}, [compartment.of([]), lock]);
    second.session.emit({ changes: [[0, 1, "bcde\n"]] });
    expect(readonly(second.session)).toEqual(["true"]);
    second.view.destroy();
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

  describe("with a prompt open", () => {
    const events: string[] = [];
    let editor: ReturnType<typeof createView>;
    let field: HTMLTextAreaElement;
    let compartment: Compartment;
    beforeEach(() => {
      jest.useFakeTimers();
      jest.spyOn(document, "hasFocus").mockReturnValue(true);
      compartment = new Compartment();
      const save = jest.fn(() => (events.push("save"), true));
      const mock = createMockEngine();
      const parent = document.createElement("div");
      document.body.append(parent);
      const view = new EditorView({
        doc: "one",
        parent,
        extensions: [
          compartment.of(kakouneWasm({ engine: mock.engine })),
          keymap.of([{ key: "Meta-s", run: save }]),
          EditorView.domEventHandlers({ blur: () => void events.push("blur"), focus: () => void events.push("focus") }),
          EditorView.updateListener.of((update) => {
            if (update.focusChanged) events.push(`focusChanged ${update.view.hasFocus}`);
          }),
        ],
      });
      editor = { view, session: mock.sessions[0] };
      view.dom.addEventListener("focusout", () => events.push("focusout"));
      field = view.dom.querySelector<HTMLTextAreaElement>(".cm-kakoune-prompt-input")!;
      view.focus();
      jest.runAllTimers();
      events.length = 0;
      expect(field.getAttribute("aria-hidden")).toBe("true");
      editor.session.emit({ mode: "prompt" });
      jest.runAllTimers();
    });
    afterEach(() => {
      editor.view.destroy();
      jest.useRealTimers();
    });

    it("does not look as if the editor lost the focus", () => {
      expect(document.activeElement).toBe(field);
      expect(field.hasAttribute("aria-hidden")).toBe(false);
      editor.view.dispatch({ changes: { from: 0, insert: "x" } });
      expect(editor.view.hasFocus).toBe(true);
      expect(editor.view.dom.classList.contains("cm-focused")).toBe(true);
      // `<c-r>` in a prompt.
      editor.session.emit({ mode: "next-key[register]" });
      expect(document.activeElement).toBe(field);
      editor.session.emit({ mode: "prompt" });
      editor.session.emit({ mode: "normal" });
      jest.runAllTimers();
      expect(document.activeElement).toBe(editor.view.contentDOM);
      expect(field.getAttribute("aria-hidden")).toBe("true");
      expect(events).toEqual([]);
    });

    it("tells when the focus really leaves the editor", () => {
      const other = document.createElement("input");
      document.body.append(other);
      other.focus();
      jest.runAllTimers();
      expect(events).toEqual(["blur", "focusout", "focusChanged false"]);
      expect(editor.view.hasFocus).toBe(false);
    });

    it("runs the host's key bindings for keys that Kakoune leaves", () => {
      const key = (init: KeyboardEventInit) => {
        const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
        field.dispatchEvent(event);
        return event.defaultPrevented;
      };
      expect(key({ key: "s", metaKey: true })).toBe(true);
      expect(events).toEqual(["save"]);
      expect(key({ key: "k", metaKey: true })).toBe(false);
      expect(editor.session.keys).not.toHaveBeenCalled();
      expect(key({ key: "s" })).toBe(true);
      expect(events).toEqual(["save"]);
      expect(editor.session.keys).toHaveBeenCalledWith("s");
    });

    it("gives the focus back when Kakoune is removed", () => {
      editor.view.dispatch({ effects: compartment.reconfigure([]) });
      expect(document.activeElement).toBe(editor.view.contentDOM);
      expect(editor.view.hasFocus).toBe(true);
      expect(Object.keys(editor.view)).not.toContain("hasFocus");
      expect(events).toEqual([]);
      editor.view.contentDOM.blur();
      expect(editor.view.hasFocus).toBe(false);
      expect(events).toContain("blur");
    });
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
