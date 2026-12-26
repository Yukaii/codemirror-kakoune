import { EditorView } from "@codemirror/view";
import type { KakouneEngine, KakouneSelections, KakouneSessionEvent, SessionOptions } from "kakoune-wasm";

jest.mock("kakoune-wasm", () => ({
  KakouneEngine: class {},
  ...jest.requireActual("../../kakoune-wasm/src/keys"),
  ...jest.requireActual("../../kakoune-wasm/src/faces"),
}));

import { history, redo, undo } from "@codemirror/commands";
import { Compartment, EditorSelection, EditorState, Prec, StateEffect, Text, Transaction, type Extension } from "@codemirror/state";
import { drawSelection, keymap, runScopeHandlers } from "@codemirror/view";
import { indentUnit } from "@codemirror/language";
import {
  joinKakouneInsertion,
  kakouneInput,
  kakouneModeField,
  kakouneSelectionsField,
  kakouneSession,
  kakouneSync,
  kakouneWasm,
  repairKakouneText,
  type KakouneWasmOptions,
} from "../src/wasm";

// jsdom has no layout, which CodeMirror measures after a while.
Range.prototype.getClientRects = () => [] as unknown as DOMRectList;

interface MockSession {
  options: SessionOptions;
  exec: jest.Mock;
  text: jest.Mock;
  setOnUndo: jest.Mock;
  pendingEvents: KakouneSessionEvent[];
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
        keys: jest.fn().mockResolvedValue(undefined),
        paste: jest.fn(),
        resize: jest.fn(),
        replace: jest.fn(),
        select: jest.fn(),
        exec: jest.fn().mockResolvedValue(undefined),
        text: jest.fn(),
        setOnUndo: jest.fn(),
        pendingEvents: [],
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

function press(view: EditorView, key: string, init: KeyboardEventInit & { modifierAltGraph?: boolean } = {}) {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  view.contentDOM.dispatchEvent(event);
  return event;
}

function paste(view: EditorView, text: string) {
  const event = Object.assign(new Event("paste", { bubbles: true, cancelable: true }), { clipboardData: { getData: () => text } });
  view.contentDOM.dispatchEvent(event);
}

const at = (...ranges: Array<[number, number, number, number]>) => ({ main: 0, ranges });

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

  it("begins a step at <c-u> in insert mode", async () => {
    const { view, session } = createView("", { history: { undo, redo } }, history());
    const type = (text: string) => session.emit({ changes: [[0, 1, `${text}\n`]], selections: cursor(text.length), input: true });
    session.emit({ mode: "insert" });
    type("a");
    type("ab");
    press(view, "u", { ctrlKey: true });
    expect(session.keys).toHaveBeenLastCalledWith("<c-u>");
    await new Promise((resolve) => setTimeout(resolve));
    type("abc");
    type("abcd");
    session.emit({ mode: "normal" });
    undo(view);
    expect(view.state.doc.toString()).toBe("ab");
    undo(view);
    expect(view.state.doc.toString()).toBe("");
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

  it("makes composed text a part of the insertion", () => {
    const { view, session } = createView("one", { history: { undo, redo } }, history({ joinToEvent: joinKakouneInsertion }));
    const now = jest.spyOn(Date, "now");
    let time = Date.now();
    const compose = (pos: number, text: string) => {
      now.mockReturnValue((time += 5000));
      view.dispatch({ changes: { from: pos, insert: text }, selection: { anchor: pos + 1 }, userEvent: "input.type.compose.start" });
      session.emit({ selections: cursor(pos + 1) });
    };
    session.emit({ mode: "insert", selections: cursor(0) });
    session.emit({ changes: [[0, 1, "xone\n"]], selections: cursor(1) });
    session.emit({ mode: "normal" });
    session.emit({ mode: "insert" });
    compose(1, "你");
    compose(2, "好");
    now.mockReturnValue((time += 5000));
    session.emit({ changes: [[0, 1, "x你好!one\n"]], selections: cursor(4) });
    session.emit({ selections: cursor(0) }); // <home>
    compose(0, "嗎");
    session.emit({ mode: "normal" });
    const docs = [];
    while (undo(view)) docs.push(view.state.doc.toString());
    expect(docs).toEqual(["xone", "one"]);
    view.destroy();
  });

  it("does not join two insertions when a filter drops the first change", () => {
    const drop = EditorState.transactionFilter.of((tr) => (tr.docChanged && tr.newDoc.toString().includes("X") ? [] : tr));
    const { view, session } = createView("", { history: { undo, redo } }, [history({ joinToEvent: joinKakouneInsertion }), drop]);
    const now = jest.spyOn(Date, "now").mockReturnValue(1e12);
    session.emit({ mode: "insert" });
    session.emit({ changes: [[0, 1, "first\n"]], selections: cursor(5) });
    session.emit({ mode: "normal", selections: cursor(4) });
    session.emit({ mode: "insert", selections: cursor(4) });
    session.emit({ changes: [[0, 1, "firsXt\n"]], selections: cursor(5) });
    now.mockReturnValue(1e12 + 100);
    session.emit({ changes: [[0, 1, "firsyt\n"]], selections: cursor(5) });
    session.emit({ mode: "normal", selections: cursor(4) });
    expect(view.state.doc.toString()).toBe("firsyt");
    undo(view);
    expect(view.state.doc.toString()).toBe("first");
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

  /** CodeMirror deletes a selection of several lines when a composition starts. */
  const start = (view: EditorView, type = "compositionstart") =>
    view.contentDOM.dispatchEvent(new CompositionEvent(type, { bubbles: true }));

  it.each(["compositionstart", "compositionupdate"])("keep selected lines in normal mode at %s", async (type) => {
    const { view, session } = createView("one\ntwo\nthree", {});
    session.emit({ selections: at([0, 0, 1, 3]) });
    start(view, type);
    expect(view.state.doc.toString()).toBe("one\ntwo\nthree");
    expect(view.state.selection.main).toMatchObject({ anchor: 0, head: 8 });
    expect(session.replace).not.toHaveBeenCalled();
    // The host's own edits are none of this.
    await Promise.resolve();
    view.dispatch({ changes: { from: 0, to: 4 }, userEvent: "input" });
    session.emit({ changes: [[0, 1, ""]] });
    expect(view.state.doc.toString()).toBe("three");
    view.destroy();
  });

  it("don't change the text in normal mode when Chrome takes one back", async () => {
    const { view, session } = createView("one\ntwo\n", {});
    session.emit({ selections: at([0, 0, 1, 3]) });
    const input = (type: string, init: InputEventInit) =>
      view.contentDOM.dispatchEvent(new InputEvent(type, { ...init, bubbles: true, cancelable: true }));
    input("input", { inputType: "insertCompositionText", data: "ㄋ", isComposing: true });
    input("beforeinput", { inputType: "deleteContentBackward" });
    // What it leaves of the whole document isn't always empty.
    const edit = { changes: { from: 0, to: 8, insert: " \n" }, userEvent: "input.type" };
    view.dispatch(edit);
    expect(view.state.doc.toString()).toBe("one\ntwo\n");
    expect(session.keys).not.toHaveBeenCalled();
    // Other input, such as a spelling correction, comes in as before.
    await new Promise((resolve) => setTimeout(resolve));
    view.dispatch(edit);
    expect(view.state.doc.toString()).toBe(" \n");
    view.destroy();
  });

  it("replace selected lines in insert mode, as one undo step", () => {
    const { view, session } = createView("one\ntwo\nthree", { history: { undo, redo } }, history());
    session.emit({ mode: "insert", selections: at([0, 0, 0, 0]), input: true });
    view.dispatch({ selection: { anchor: 0, head: 7 } });
    const now = jest.spyOn(Date, "now").mockReturnValue(1e12);
    start(view);
    expect(view.state.doc.toString()).toBe("\nthree");
    // Newer versions of CodeMirror do the same; they find nothing left.
    expect(session.replace.mock.calls).toEqual([[0, 0, 1, 3, ""]]);
    now.mockReturnValue(1e12 + 5000);
    view.dispatch({ changes: { from: 0, insert: "你" }, userEvent: "input.type.compose.start" });
    undo(view);
    expect(view.state.doc.toString()).toBe("one\ntwo\nthree");
    view.destroy();
  });

  it("can be used at several carets", async () => {
    // Kakoune's report of the carets would end the composition in Chrome.
    const { view, session } = createView("one two one", {});
    session.emit({ mode: "insert", selections: at([0, 0, 0, 0], [0, 8, 0, 8]) });
    const cursors = () => [...view.dom.querySelectorAll(".cm-kakoune-cursor")].map((cursor) => view.posAtDOM(cursor));
    start(view);
    view.dispatch({
      changes: [{ from: 0, insert: "に" }, { from: 8, insert: "に" }],
      selection: EditorSelection.create([EditorSelection.cursor(1), EditorSelection.cursor(10)]),
      userEvent: "input.type.compose.start",
    });
    expect(cursors()).toEqual([1, 10]);
    const { selection } = view.state;
    session.emit({ selections: at([0, 1, 0, 1], [0, 9, 0, 9]) });
    expect(view.state.selection).toBe(selection);
    view.contentDOM.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "に" }));
    await new Promise((resolve) => setTimeout(resolve));
    expect(view.state.selection.ranges.map(({ head }) => head)).toEqual([1, 9]);
    view.destroy();
  });

  it("run the character of a dead key as a command in normal mode", async () => {
    const { view, session } = createView("one", {});
    const compose = async () => {
      view.contentDOM.dispatchEvent(new InputEvent("input", { inputType: "insertCompositionText", data: "~", isComposing: true, bubbles: true }));
      await Promise.resolve();
      view.contentDOM.dispatchEvent(new InputEvent("beforeinput", { inputType: "insertText", data: "~", bubbles: true, cancelable: true }));
    };
    press(view, "Dead", { code: "BracketLeft", keyCode: 229 });
    await compose();
    expect(session.keys.mock.calls).toEqual([["~"]]);
    // But not what an input method types.
    press(view, "Process", { keyCode: 65 });
    await compose();
    expect(session.keys).toHaveBeenCalledTimes(1);
    view.destroy();
  });

  it("type characters with Option on a Mac", () => {
    const platform = jest.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const { view, session } = createView("one", {});
    const five = { altKey: true, code: "KeyL" }; // "@" on a German keyboard
    for (const mode of ["insert", "prompt", "next-key[replace-char]", "normal"]) {
      session.emit({ mode });
      press(view, "@", five);
    }
    expect(session.keys.mock.calls).toEqual([["@"], ["@"], ["@"], ["<a-l>"]]);
    platform.mockRestore();
    view.destroy();
  });

  it("don't take Option with a dead key, but where it types an accent", () => {
    const { view, session } = createView("one", {});
    const dead = { altKey: true, code: "KeyI", keyCode: 229 };
    expect(press(view, "Dead", dead).defaultPrevented).toBe(true);
    session.emit({ mode: "next-key[object-select-inner]" });
    expect(press(view, "Dead", dead).defaultPrevented).toBe(true);
    expect(session.keys.mock.calls).toEqual([["<a-i>"], ["<a-i>"]]);
    session.emit({ mode: "insert" });
    expect(press(view, "Dead", dead).defaultPrevented).toBe(false);
    session.emit({ mode: "normal" });
    expect(press(view, "Dead", { code: "KeyI", keyCode: 229 }).defaultPrevented).toBe(false);
    expect(session.keys).toHaveBeenCalledTimes(2);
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
    expect(session.keys.mock.calls).toEqual([["a"], ["你<lt>"]]);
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

    it("keeps the selection when the prompt closes", () => {
      // Chrome puts the caret at the start of an element that gets the focus.
      const { contentDOM } = editor.view;
      const focus = contentDOM.focus.bind(contentDOM);
      contentDOM.focus = (options) => {
        focus(options);
        document.getSelection()!.collapse(contentDOM, 0);
      };
      editor.session.emit({ mode: "normal", selections: at([0, 1, 0, 2]) });
      const { anchorOffset, focusOffset } = document.getSelection()!;
      expect([anchorOffset, focusOffset]).not.toEqual([0, 0]);
      document.dispatchEvent(new Event("selectionchange"));
      jest.runAllTimers();
      expect(editor.view.state.selection.main).toMatchObject({ anchor: 1, head: 3 });
    });

    it("keeps the selection when the prompt opens and closes at once", () => {
      const { contentDOM } = editor.view;
      const focus = contentDOM.focus.bind(contentDOM);
      contentDOM.focus = (options) => {
        focus(options);
        document.getSelection()!.collapse(contentDOM, 0); // as Chrome does
      };
      editor.session.emit({ mode: "normal", selections: at([0, 1, 0, 2]) });
      jest.runAllTimers();
      // Before the browser reports that the selection of the page has changed.
      editor.session.emit({ mode: "prompt" });
      editor.session.emit({ mode: "normal" });
      document.dispatchEvent(new Event("selectionchange"));
      jest.runAllTimers();
      expect(editor.view.state.selection.main).toMatchObject({ anchor: 1, head: 3 });
    });

    it("gives the field the focus when it comes back", () => {
      editor.view.dom.addEventListener("focusin", () => events.push("focusin"));
      const other = document.createElement("input");
      document.body.append(other);
      other.focus();
      jest.runAllTimers();
      events.length = 0;
      editor.view.focus();
      jest.runAllTimers();
      expect(document.activeElement).toBe(field);
      expect(events).toEqual(["focus", "focusin", "focusChanged true"]);
      editor.view.contentDOM.focus(); // a click on the text
      expect(document.activeElement).toBe(field);
      editor.session.emit({ mode: "normal" });
      expect(document.activeElement).toBe(editor.view.contentDOM);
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

describe("kakouneWasm (CodeMirror 6) edits by other people", () => {
  /** Two editors of one text, each getting the other's changes later. */
  it("leaves a place for them in text that Kakoune joins", () => {
    const { view, session } = createView("one\n  two\nthree", {});
    const sent: Transaction[] = [];
    view.dispatch({ effects: StateEffect.appendConfig.of(EditorView.updateListener.of((u) => sent.push(...u.transactions.filter((tr) => tr.docChanged)))) });
    const peer = new EditorView({ doc: view.state.doc });
    const peerEdit = peer.state.update({ changes: { from: 8, insert: "X" } });
    peer.dispatch(peerEdit);

    session.emit({ changes: [[0, 3, "one two three\n"]], selections: at([0, 0, 0, 12]), input: true });
    const [join] = sent;
    peer.dispatch({ changes: join.changes.map(peerEdit.changes, true) });
    view.dispatch({ changes: peerEdit.changes.map(join.changes) });

    expect(view.state.doc.toString()).toBe("one twXo three");
    expect(peer.state.doc.eq(view.state.doc)).toBe(true);
    expect(session.replace).toHaveBeenLastCalledWith(0, 6, 0, 6, "X");
    peer.destroy();
    view.destroy();
  });

  /** What an edit does that comes while another editor of the engine gets its events. */
  it("are rebased over changes of Kakoune's that have yet to arrive", () => {
    const { view, session } = createView("one\ntwo\nend", {});
    const later: KakouneSessionEvent[] = [
      { changes: [[0, 1, ""]], selections: at([0, 1, 0, 1]) },
      { changes: [[0, 1, "tXwo\n"]], selections: at([0, 2, 0, 2]), input: true },
      { mode: "insert" },
    ];
    session.pendingEvents.push(...later);
    view.dispatch({ changes: [{ from: 0, insert: "+log" }, { from: 8, to: 9 }] });
    view.dispatch({ changes: { from: 4, insert: "!" }, selection: { anchor: 9 } });
    expect(view.state.doc.toString()).toBe("+log!one\ntwo\nnd");
    // Kakoune has "tXwo\nend".
    expect(session.replace.mock.calls).toEqual([[1, 0, 1, 1, ""], [0, 0, 0, 0, "+log"], [0, 4, 0, 4, "!"]]);
    for (const event of session.pendingEvents.splice(0)) session.emit(event);
    expect(view.state.doc.toString()).toBe("+log!tXwo\nnd");
    view.destroy();
  });

  it("keep the word together that is being typed at the same place", () => {
    const { view, session } = createView("one atwo", {});
    session.emit({ mode: "insert", selections: at([0, 5, 0, 5]) });
    view.dispatch({ changes: { from: 5, insert: "|" } });
    expect(session.replace).toHaveBeenCalledWith(0, 5, 0, 5, "|");
    // Kakoune's own caret went after the "|".
    expect(session.select).toHaveBeenCalledWith([[0, 5, 0, 5]], 0);
    view.destroy();
  });

  it("keep what Kakoune has selected besides the caret", () => {
    const { view, session } = createView("one two", {});
    session.emit({ mode: "insert", selections: at([0, 0, 0, 3]) }); // `a` on "one"
    view.dispatch({ changes: { from: 3, insert: "|" } });
    expect(session.select.mock.calls).toEqual([[[[0, 0, 0, 3]], 0]]);
    // Elsewhere, Kakoune knows best.
    view.dispatch({ changes: { from: 0, to: 1 } });
    view.dispatch({ changes: { from: 5, insert: "|" } });
    expect(session.select).toHaveBeenCalledTimes(1);
    view.destroy();
  });

  it("do not scroll", () => {
    const { view, session } = createView("one\ntwo", {});
    const scrolls: boolean[] = [];
    view.dispatch({ effects: StateEffect.appendConfig.of(EditorView.updateListener.of((u) => u.transactions.forEach((tr) => scrolls.push(tr.scrollIntoView)))) });
    scrolls.length = 0;
    session.emit({ selections: at([1, 1, 1, 1]) });
    session.emit({ selections: at([1, 0, 1, 0]), input: true });
    expect(scrolls).toEqual([false, true]);
    view.destroy();
  });

  it("may begin or end within a surrogate pair", () => {
    const { view, session } = createView("a😀b", {});
    view.dispatch({ changes: { from: 1, to: 2 } });
    expect(session.replace).toHaveBeenLastCalledWith(0, 1, 0, 3, "\ude00");
    view.dispatch({ changes: { from: 1, to: 2, insert: "😀" } });
    view.dispatch({ changes: { from: 2, insert: "-" } });
    expect(session.replace).toHaveBeenLastCalledWith(0, 1, 0, 3, "\ud83d-\ude00");
    view.destroy();
  });
});

describe("kakouneWasm (CodeMirror 6) selections of the host", () => {
  it("of one character are not made a caret by caretInNormalMode", () => {
    const { view, session } = createView("one two", { caretInNormalMode: true });
    view.dispatch({ selection: { anchor: 4, head: 5 } });
    session.emit({ selections: at([0, 4, 0, 4]) });
    expect(view.state.selection.main).toMatchObject({ anchor: 4, head: 5 });
    // Kakoune's own are.
    session.emit({ selections: at([0, 5, 0, 5]) });
    expect(view.state.selection.main).toMatchObject({ anchor: 5, head: 5 });
    view.destroy();
  });

  it("have their caret at the end in insert mode", () => {
    const { view, session } = createView("one two three", {});
    session.emit({ mode: "insert", selections: at([0, 0, 0, 0]) });
    view.dispatch({ selection: { anchor: 4, head: 7 } });
    session.emit({ selections: at([0, 4, 0, 6]) });
    expect(view.posAtDOM(view.dom.querySelector(".cm-kakoune-cursor")!)).toBe(7);
    view.destroy();
  });

  it("follow their character when a listener inserts text before it", () => {
    let once = true;
    const { view, session } = createView("one two", { caretInNormalMode: true }, EditorView.updateListener.of((update) => {
      if (update.docChanged && once) {
        once = false;
        update.view.dispatch({ changes: { from: 0, insert: "# " } });
      }
    }));
    session.emit({ changes: [[0, 1, "two\n"]], selections: at([0, 0, 0, 0]) });
    expect(view.state.doc.toString()).toBe("# two");
    expect(session.select).toHaveBeenLastCalledWith([[0, 2, 0, 2]], 0);
    view.destroy();
  });

  function inserting(options: Omit<KakouneWasmOptions, "engine"> = {}) {
    const editor = createView("one two three", options);
    const { view, session } = editor;
    session.emit({ mode: "insert", selections: at([0, 0, 0, 0]) });
    view.dispatch({ selection: { anchor: 4, head: 7 } });
    session.emit({ selections: at([0, 4, 0, 6]) });
    return editor;
  }

  it("stay in insert mode until Kakoune types or moves", () => {
    const { view, session } = inserting();
    expect(view.state.selection.main).toMatchObject({ anchor: 4, head: 7 });
    view.dispatch({ changes: { from: 0, insert: "p " } });
    session.emit({ selections: at([0, 6, 0, 8]) });
    expect(view.state.selection.main).toMatchObject({ anchor: 6, head: 9 });
    session.emit({ selections: at([0, 5, 0, 5]), input: true });
    expect(view.state.selection.main).toMatchObject({ anchor: 5, head: 5 });
    view.destroy();
  });

  it("are kept if set while Kakoune enters insert mode", () => {
    const { view, session } = createView("one two three", {});
    view.dispatch({ selection: { anchor: 4, head: 7 } });
    session.emit({ mode: "insert", selections: at([0, 4, 0, 6]) });
    expect(view.state.selection.main).toMatchObject({ anchor: 4, head: 7 });
    view.destroy();
  });

  it("but not what was selected before", () => {
    const { view, session } = createView("one two three", {});
    view.dispatch({ selection: { anchor: 4, head: 7 } });
    session.emit({ selections: at([0, 4, 0, 6]) });
    view.dispatch({ selection: { anchor: 4, head: 7 } }); // nothing new for Kakoune
    session.emit({ mode: "insert", input: true });
    expect(view.state.selection.main).toMatchObject({ anchor: 6, head: 6 });
    view.destroy();
  });

  it("are replaced by what is typed in insert mode", () => {
    const { view, session } = inserting();
    const select = (anchor: number, head: number) => view.dispatch({ selection: { anchor, head } });
    press(view, "x");
    expect(session.keys).toHaveBeenLastCalledWith("<a-;><a-d>x");
    select(0, 3);
    press(view, "Enter");
    expect(session.keys).toHaveBeenLastCalledWith("<a-;><a-d><ret>");
    select(4, 7);
    press(view, "Backspace");
    expect(session.keys).toHaveBeenLastCalledWith("<a-;><a-d>");
    select(0, 3);
    press(view, "ArrowLeft");
    expect(session.keys).toHaveBeenLastCalledWith("<left>");
    session.keys.mockClear();
    paste(view, "text");
    expect(session.keys.mock.calls).toEqual([["<a-;><a-d>"]]);
    expect(session.paste).toHaveBeenCalledWith("text");
    view.destroy();
  });

  it("are replaced once, even if Kakoune takes a while to say so", () => {
    const { view, session } = inserting();
    for (const key of ["A", "B", "Backspace"]) press(view, key);
    expect(session.keys.mock.calls).toEqual([["<a-;><a-d>A"], ["B"], ["<backspace>"]]);
    session.emit({ changes: [[0, 1, "one A three\n"]], selections: at([0, 5, 0, 5]), input: true });
    session.keys.mockClear();
    view.dispatch({ selection: { anchor: 0, head: 3 } });
    press(view, "h", { ctrlKey: true });
    press(view, "h", { ctrlKey: true });
    expect(session.keys.mock.calls).toEqual([["<a-;><a-d>"], ["<c-h>"]]);
    view.destroy();
  });

  it("are not deleted by a key in another mode, nor is anything at a caret", () => {
    const { view, session } = createView("one two three", {});
    view.dispatch({ selection: { anchor: 4, head: 7 } });
    press(view, "x");
    expect(session.keys).toHaveBeenLastCalledWith("x");
    session.emit({ selections: at([0, 4, 0, 6]) });
    session.emit({ mode: "insert", selections: at([0, 4, 0, 6]), input: true });
    press(view, "x");
    expect(session.keys).toHaveBeenLastCalledWith("x");
    view.destroy();
  });

  it("can be a caret when Kakoune has selected one character", () => {
    const { view, session } = createView("one two", { caretInNormalMode: true });
    session.emit({ selections: { main: 1, ranges: [[0, 0, 0, 2], [0, 4, 0, 4]] } });
    expect(view.state.selection.toJSON()).toEqual({ ranges: [{ anchor: 0, head: 3 }, { anchor: 4, head: 4 }], main: 1 });
    expect(view.contentDOM.querySelector(".cm-kakoune-cursor-main")?.textContent).toBe("t");
    // It is still the same selection to Kakoune.
    view.dispatch({ selection: { anchor: 4 } });
    expect(session.select).toHaveBeenLastCalledWith([[0, 4, 0, 4]], 0);
    view.destroy();

    const other = createView("one two", {});
    other.session.emit({ selections: at([0, 4, 0, 4]) });
    expect(other.view.state.selection.main).toMatchObject({ anchor: 4, head: 5 });
    other.view.destroy();
  });

  describe.each([false, true])("stay on their characters when a filter adds a change (caretInNormalMode: %s)", (caretInNormalMode) => {
    const twice: KakouneSelections["ranges"] = [[0, 1, 0, 1], [0, 4, 0, 4]];
    // The text with the change, what is selected, where the filter adds ">", and what is selected then.
    it.each<[name: string, text: string, ranges: KakouneSelections["ranges"], at: number, expected: KakouneSelections["ranges"], cursors: string[]]>([
      ["before", "axcdef", [[0, 1, 0, 1]], 0, [[0, 2, 0, 2]], ["x"]],
      ["right before", "axcdef", [[0, 1, 0, 1]], 1, [[0, 2, 0, 2]], ["x"]],
      ["inside", "axyzef", [[0, 1, 0, 3]], 2, [[0, 1, 0, 4]], ["z"]],
      ["inside, backwards", "axyzef", [[0, 3, 0, 1]], 2, [[0, 4, 0, 1]], ["x"]],
      ["right after", "axydef", [[0, 1, 0, 2]], 3, [[0, 1, 0, 2]], ["y"]],
      ["after", "axydef", [[0, 1, 0, 2]], 5, [[0, 1, 0, 2]], ["y"]],
      ["before several", "ax ay ab", twice, 0, [[0, 2, 0, 2], [0, 5, 0, 5]], ["x", "y"]],
      ["between several", "ax ay ab", twice, 3, [[0, 1, 0, 1], [0, 5, 0, 5]], ["x", "y"]],
      ["after several", "ax ay ab", twice, 7, [[0, 1, 0, 1], [0, 4, 0, 4]], ["x", "y"]],
    ])("%s", (_name, text, ranges, at, expected, cursors) => {
      const { view, session } = createView("abcdef", { caretInNormalMode }, EditorState.transactionFilter.of((tr) =>
        tr.docChanged ? [tr, { changes: { from: at, insert: ">" }, sequential: true }] : tr));
      session.emit({ changes: [[0, 1, `${text}\n`]], selections: { main: 0, ranges } });
      expect(view.state.doc.toString()).toBe(`${text.slice(0, at)}>${text.slice(at)}`);
      expect(session.replace.mock.calls).toEqual([[0, at, 0, at, ">"]]);
      expect(session.select).toHaveBeenLastCalledWith(expected, 0);
      expect(Array.from(view.contentDOM.querySelectorAll(".cm-kakoune-cursor"), (el) => el.textContent)).toEqual(cursors);
      view.destroy();
    });

    it("also if the filter drops Kakoune's change", () => {
      const { view, session } = createView("ab", { caretInNormalMode }, EditorState.transactionFilter.of((tr) =>
        tr.docChanged ? [{ effects: tr.effects, annotations: kakouneSync.of(true) }, { changes: { from: 0, insert: ">" } }] : tr));
      session.emit({ changes: [[0, 1, "abcdef\n"]], selections: { main: 0, ranges: [[0, 5, 0, 5]] } });
      expect(view.state.doc.toString()).toBe(">ab");
      expect(session.replace.mock.calls).toEqual([[0, 0, 0, 6, ">ab"]]);
      view.destroy();
    });
  });

  it("in insert mode, stay before what a filter adds at the caret", () => {
    const { view, session } = createView("ab", {}, EditorState.transactionFilter.of((tr) =>
      tr.docChanged ? [tr, { changes: { from: 2, insert: ">" }, sequential: true }] : tr));
    session.emit({ mode: "insert", changes: [[0, 1, "axb\n"]], selections: at([0, 2, 0, 2]) });
    expect(view.state.doc.toString()).toBe("ax>b");
    expect(view.state.selection.main.head).toBe(2);
    expect(view.contentDOM.querySelector(".cm-kakoune-cursor")?.textContent).toBe(">");
    expect(session.select).toHaveBeenLastCalledWith([[0, 2, 0, 2]], 0);
    view.destroy();
  });
});

describe("kakouneWasm (CodeMirror 6) keys", () => {
  it("are left to the browser if onKey says so", () => {
    const bound = jest.fn(() => false);
    const { view, session } = createView("one", { onKey: (event) => event.ctrlKey && "skip" }, keymap.of([{ key: "Ctrl-c", run: bound }]));
    expect(press(view, "c", { ctrlKey: true }).defaultPrevented).toBe(false);
    expect(bound).toHaveBeenCalledTimes(1); // the host's other bindings first
    expect(session.keys).not.toHaveBeenCalled();
    expect(press(view, "c").defaultPrevented).toBe(true);
    expect(session.keys.mock.calls).toEqual([["c"]]);
    view.destroy();
  });

  it("and pastes and drops go to the host's own handlers first", () => {
    const taken: string[] = [];
    let take = true;
    const takes = (type: string) => () => {
      if (take) taken.push(type);
      return take;
    };
    const { view, session } = createView("one", {}, EditorView.domEventHandlers({ paste: takes("paste"), drop: takes("drop") }));
    paste(view, "x");
    view.contentDOM.dispatchEvent(new Event("drop", { bubbles: true, cancelable: true }));
    expect(taken).toEqual(["paste", "drop"]);
    expect(session.paste).not.toHaveBeenCalled();
    take = false;
    paste(view, "x");
    expect(session.paste).toHaveBeenCalledWith("x");
    view.destroy();
  });

  it("types characters of AltGr", () => {
    jest.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    const { view, session } = createView("", {});
    expect(press(view, "@", { code: "KeyQ", ctrlKey: true, altKey: true, modifierAltGraph: true }).defaultPrevented).toBe(true);
    expect(session.keys.mock.calls).toEqual([["@"]]);
    view.destroy();
  });

  it("lets the host have a key first", () => {
    const onKey = jest.fn((event: KeyboardEvent) => event.key === "Enter" || (event.ctrlKey && event.key === "s"));
    const { view, session } = createView("one", { onKey });
    expect(press(view, "Enter").defaultPrevented).toBe(true);
    expect(press(view, "s", { ctrlKey: true }).defaultPrevented).toBe(true);
    expect(session.keys).not.toHaveBeenCalled();
    const event = press(view, "s");
    expect(onKey).toHaveBeenLastCalledWith(event, view);
    expect(session.keys.mock.calls).toEqual([["s"]]);
    // In a prompt as well.
    session.emit({ mode: "prompt" });
    view.dom.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", cancelable: true }));
    expect(onKey).toHaveBeenCalledTimes(4);
    expect(session.keys).toHaveBeenCalledTimes(1);
    view.destroy();
  });

  it("lets the host's own bindings have a key", () => {
    const run = jest.fn(() => true);
    const { view, session } = createView(
      "one",
      {
        onKey: (event, view) =>
          view.state.field(kakouneModeField) === "insert" && ["Enter", "n"].includes(event.key) &&
          (event.shiftKey || event.ctrlKey) && runScopeHandlers(view, event, "editor"),
      },
      keymap.of([{ key: "Shift-Enter", run }, { key: "Ctrl-n", run }]),
    );
    press(view, "Enter", { shiftKey: true });
    expect(run).not.toHaveBeenCalled();
    session.emit({ mode: "insert", selections: at([0, 0, 0, 0]) });
    session.keys.mockClear();
    press(view, "Enter", { shiftKey: true });
    press(view, "n", { ctrlKey: true, code: "KeyN" });
    expect(run).toHaveBeenCalledTimes(2);
    expect(session.keys).not.toHaveBeenCalled();
    press(view, "Enter");
    expect(session.keys.mock.calls).toEqual([["<ret>"]]);
    view.destroy();
  });

  it("does not lose the first keys after a refused composition", async () => {
    // jsdom looks like Safari to CodeMirror, which then ignores a key.
    const { view, session } = createView("one", {});
    const input = (type: string, init: InputEventInit) => {
      const event = new InputEvent(type, { bubbles: true, cancelable: true, ...init });
      view.contentDOM.dispatchEvent(event);
      return event.defaultPrevented;
    };
    const compose = async () => {
      input("input", { inputType: "insertCompositionText", data: "你", isComposing: true });
      await Promise.resolve();
    };
    await compose();
    press(view, "d");
    press(view, "w");
    expect(session.keys.mock.calls).toEqual([["d"], ["w"]]);
    // On a virtual keyboard: the text is dropped once.
    await compose();
    expect(input("beforeinput", { inputType: "insertText", data: "你" })).toBe(true);
    expect(session.keys).toHaveBeenCalledTimes(2);
    input("beforeinput", { inputType: "insertText", data: "x" });
    expect(session.keys).toHaveBeenLastCalledWith("x");
    // A cancelled one commits nothing.
    await compose();
    input("input", { inputType: "insertCompositionText", data: "", isComposing: true });
    input("beforeinput", { inputType: "insertText", data: "y" });
    expect(session.keys).toHaveBeenLastCalledWith("y");
    view.destroy();
  });
});

describe("kakouneWasm (CodeMirror 6) errors of the host", () => {
  const open = () => {
    const errors: unknown[] = [];
    const fail = { filter: false, listener: false };
    const editor = createView("one two", {}, [
      EditorState.transactionFilter.of((tr) => {
        if (fail.filter) throw new Error("filter");
        return tr;
      }),
      EditorView.updateListener.of(() => {
        if (fail.listener) throw new Error("listener");
      }),
      EditorView.exceptionSink.of((error) => errors.push(error)),
    ]);
    return { ...editor, errors, fail };
  };

  it("a filter that throws refuses the text, and Kakoune's is corrected", () => {
    const { view, session, errors, fail } = open();
    fail.filter = true;
    session.emit({ changes: [[0, 1, " two\n"]], selections: at([0, 0, 0, 0]), mode: "insert" });
    fail.filter = false;
    expect(errors).toEqual([new Error("filter")]);
    expect(view.state.doc.toString()).toBe("one two");
    expect(view.state.field(kakouneModeField)).toBe("insert");
    expect(session.replace.mock.calls).toEqual([[0, 0, 0, 0, "one"]]);
    session.emit({ changes: [[0, 1, "xone two\n"]] });
    expect(view.state.doc.toString()).toBe("xone two");
    view.destroy();
  });

  it("a filter that throws does not keep a selection or a mode from the editor", () => {
    const { view, session, fail } = open();
    fail.filter = true;
    session.emit({ selections: at([0, 4, 0, 6]), mode: "next-key[x]" });
    expect(view.state.selection.main).toMatchObject({ anchor: 4, head: 7 });
    expect(view.state.field(kakouneModeField)).toBe("next-key[x]");
    view.destroy();
  });

  it("a listener that throws changes nothing", () => {
    const { view, session, errors, fail } = open();
    fail.listener = true;
    session.emit({ changes: [[0, 1, " two\n"]], selections: at([0, 0, 0, 0]) });
    fail.listener = false;
    expect(errors).toEqual([new Error("listener")]);
    expect(session.replace).not.toHaveBeenCalled();
    session.emit({ changes: [[0, 1, "two\n"]] });
    expect(view.state.doc.toString()).toBe("two");
    view.destroy();
  });
});

describe("kakouneWasm (CodeMirror 6) settings and checks", () => {
  it("takes its settings back when syncIndent is removed", () => {
    const { engine } = createMockEngine();
    const compartment = new Compartment();
    const view = new EditorView({ extensions: compartment.of(kakouneWasm({ engine, syncIndent: true })) });
    const exec = kakouneSession(view)!.exec as jest.Mock;
    exec.mockClear();
    for (let i = 0; i < 2; i++) view.dispatch({ effects: compartment.reconfigure(kakouneWasm({ engine })) });
    expect(exec.mock.calls).toEqual([["unset-option buffer indentwidth; unset-option buffer tabstop", { immediate: true }]]);
    view.destroy();
  });

  it("shows Kakoune's status in a status line that comes back", async () => {
    const { engine, sessions } = createMockEngine();
    const compartment = new Compartment();
    const view = new EditorView({ parent: document.body, extensions: compartment.of(kakouneWasm({ engine, statusLine: false })) });
    sessions[0].emit({ ui: drawStatus });
    view.dispatch({ effects: compartment.reconfigure(kakouneWasm({ engine })) });
    await Promise.resolve();
    expect(view.dom.querySelector(".cm-kakoune-status-left")?.textContent).toBe(":ec");
    view.destroy();
  });

  it("leaves insert mode when the editor becomes read-only", async () => {
    const readOnly = new Compartment();
    const scrolls: boolean[] = [];
    const { view, session } = createView("one", {}, [
      readOnly.of([]),
      EditorView.updateListener.of((u) => u.transactions.forEach((tr) => scrolls.push(tr.scrollIntoView))),
    ]);
    session.emit({ mode: "insert", selections: at([0, 1, 0, 1]), input: true });
    expect(session.keys).not.toHaveBeenCalled();
    scrolls.length = 0;
    view.dispatch({ effects: readOnly.reconfigure(EditorState.readOnly.of(true)) });
    expect(session.keys.mock.calls).toEqual([["<esc>"]]);
    session.emit({ mode: "normal", selections: at([0, 0, 0, 0]), input: true });
    expect(scrolls).toEqual([false, false]);
    await new Promise((resolve) => setTimeout(resolve));
    session.emit({ selections: at([0, 1, 0, 1]), input: true });
    expect(scrolls).toEqual([false, false, true]);
    view.destroy();
  });

  it("gives Kakoune CodeMirror's indentation, if asked to", () => {
    const indent = new Compartment();
    const { view, session } = createView("one", { syncIndent: true }, [indent.of(indentUnit.of("  ")), EditorState.tabSize.of(8)]);
    expect(session.exec.mock.calls).toEqual([["set-option buffer indentwidth 2; set-option buffer tabstop 8", { immediate: true }]]);
    view.dispatch({ selection: { anchor: 1 } });
    view.dispatch({ effects: indent.reconfigure(indentUnit.of("\t")) });
    expect(session.exec.mock.calls.slice(1)).toEqual([["set-option buffer indentwidth 0; set-option buffer tabstop 8", { immediate: true }]]);
    view.destroy();
    const other = createView("one", {});
    expect(other.session.exec).not.toHaveBeenCalled();
    other.view.destroy();
  });

  it("repairs Kakoune's text", async () => {
    const { view, session } = createView("one\ntwo", {});
    session.text.mockResolvedValue("one\ntwo");
    expect(await repairKakouneText(view)).toBe(false);
    expect(session.replace).not.toHaveBeenCalled();
    session.text.mockResolvedValue("one\n2");
    expect(await repairKakouneText(view)).toBe(true);
    expect(session.replace.mock.calls).toEqual([[1, 0, 1, 1, "two"]]);
    // An edit while Kakoune answers is no difference.
    session.text.mockImplementationOnce(async () => {
      view.dispatch({ changes: { from: 0, to: 4 } });
      return "one\ntwo";
    });
    session.text.mockResolvedValue("two");
    expect(await repairKakouneText(view)).toBe(false);
    view.destroy();
    expect(await repairKakouneText(view)).toBe(false);
  });

  it("does not take an answer for the text when that changed and changed back meanwhile", async () => {
    const { view, session } = createView("one", {});
    // `d`, then the repair, then `u`, before Kakoune answers.
    session.emit({ changes: [[0, 1, "ne\n"]] });
    session.text.mockImplementationOnce(async () => {
      session.emit({ changes: [[0, 1, "one\n"]] });
      return "ne";
    });
    session.text.mockResolvedValue("one");
    expect(await repairKakouneText(view)).toBe(false);
    session.text.mockImplementationOnce(async () => {
      session.emit({ changes: [[0, 1, "ne\n"]] });
      session.emit({ changes: [[0, 1, "one\n"]] });
      return "ne";
    });
    expect(await repairKakouneText(view)).toBe(false);
    expect(session.replace).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe("one");
    view.destroy();
  });

  it("has nothing to repair in an editor that is destroyed meanwhile", async () => {
    const { view, session } = createView("one", {});
    session.text.mockImplementation(async () => {
      view.destroy();
      throw new Error("The Kakoune session is closed");
    });
    expect(await repairKakouneText(view)).toBe(false);
  });

  it("does not try to repair characters that Kakoune has no place for", async () => {
    const { view, session } = createView("a\ud800b\0", {});
    session.text.mockResolvedValue("a\ufffdb\0");
    expect(await repairKakouneText(view)).toBe(false);
    session.text.mockResolvedValue("a\ufffdc\0");
    expect(await repairKakouneText(view)).toBe(true);
    view.destroy();
  });

  it("uses the options of the last reconfiguration", () => {
    const compartment = new Compartment();
    const { engine, sessions } = createMockEngine();
    const calls: string[] = [];
    const options = (name: string): KakouneWasmOptions => ({
      engine,
      history: { undo: () => (calls.push(`${name} undo`), true), redo },
      onCommand: () => (calls.push(`${name} command`), true),
      onKey: () => (calls.push(`${name} key`), true),
      renderStatus: () => void calls.push(`${name} status`),
    });
    const view = new EditorView({ extensions: compartment.of(kakouneWasm(options("old"))) });
    view.dispatch({ effects: compartment.reconfigure(kakouneWasm(options("new"))) });
    expect(sessions).toHaveLength(1);
    const [session] = sessions;
    session.options.onCommand!({ name: "write", force: false, args: [] });
    session.options.onUndo!("undo");
    session.emit({ ui: drawStatus });
    press(view, "x");
    expect(calls).toEqual(["new command", "new undo", "new status", "new key"]);
    expect(session.setOnUndo).not.toHaveBeenCalled();

    view.dispatch({ effects: compartment.reconfigure(kakouneWasm({ engine })) });
    expect(session.setOnUndo.mock.calls).toEqual([[undefined]]);
    expect(session.options.onCommand!({ name: "write", force: false, args: [] })).toBe(false);
    view.dispatch({ effects: compartment.reconfigure(kakouneWasm(options("again"))) });
    session.setOnUndo.mock.calls[1][0]("undo");
    expect(calls.at(-1)).toBe("again undo");
    view.destroy();
  });

  it("reports a session that can't be opened, and leaves the keys to CodeMirror", () => {
    const { engine, sessions } = createMockEngine();
    const errors: unknown[] = [];
    const extensions = [kakouneWasm({ engine }), EditorView.exceptionSink.of((error) => errors.push(error))];
    const view = new EditorView({ doc: "one two", extensions });
    sessions[0].emit({ mode: "prompt" });
    sessions[0].options.onError!(new Error("out of memory"));
    expect(errors).toEqual([new Error("out of memory")]);
    expect(view.state.field(kakouneModeField)).toBe("");
    // A plain editor again: keys, input methods and the selection are CodeMirror's.
    expect(press(view, "x").defaultPrevented).toBe(false);
    view.dispatch({ changes: { from: 0, insert: "你" }, userEvent: "input.type.compose" });
    expect(view.state.doc.toString()).toBe("你one two");
    expect(view.dom.querySelector(".cm-kakoune-cursor")).toBeNull();
    expect(view.dom.classList.contains("cm-kakoune-drawn")).toBe(false);
    view.destroy();

    // The host can put something else in its place at once.
    const compartment = new Compartment();
    const onError = jest.fn((_error: unknown, editor: EditorView) =>
      editor.dispatch({ effects: compartment.reconfigure(EditorView.editorAttributes.of({ class: "other" })) }));
    const other = new EditorView({ doc: "one", extensions: [
      compartment.of(kakouneWasm({ engine, onError })), EditorView.exceptionSink.of((error) => errors.push(error)),
    ] });
    sessions[1].options.onError!(new Error("unreachable"));
    expect(onError).toHaveBeenCalledWith(new Error("unreachable"), other);
    expect(errors).toHaveLength(1);
    expect(other.dom.classList.contains("other")).toBe(true);
    other.destroy();
    sessions[1].options.onError!(new Error("late"));
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("does not hide the selection or the cursor of other editors", () => {
    const { view } = createView("one", {});
    const other = new EditorView({ doc: "two", parent: document.body, extensions: drawSelection() });
    const display = (editor: EditorView, layer: string) => getComputedStyle(editor.dom.querySelector(layer)!).display;
    for (const layer of [".cm-selectionLayer", ".cm-cursorLayer"]) {
      expect(display(view, layer)).toBe("none");
      expect(display(other, layer)).not.toBe("none");
    }
    expect(getComputedStyle(other.contentDOM).caretColor).toBe(getComputedStyle(new EditorView({ parent: document.body, extensions: drawSelection() }).contentDOM).caretColor);
    other.destroy();
    view.destroy();
  });
});
