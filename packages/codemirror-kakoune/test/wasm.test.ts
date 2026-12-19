import { EditorView } from "@codemirror/view";
import type { KakouneEngine, KakouneSessionEvent, SessionOptions } from "kakoune-wasm";

jest.mock("kakoune-wasm", () => ({
  KakouneEngine: class {},
  charKey: (ch: string) => ch,
  keyFromEvent: (e: KeyboardEvent) => (e.key === "Enter" ? "<ret>" : undefined),
  ...jest.requireActual("../../kakoune-wasm/src/faces"),
}));

import { Prec, StateEffect, type Extension } from "@codemirror/state";
import {
  kakouneInput,
  kakouneModeField,
  kakouneSelectionsField,
  kakouneWasm,
  type KakouneWasmOptions,
} from "../src/wasm";

interface MockSession {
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

function createView(doc: string, options: Omit<KakouneWasmOptions, "engine">) {
  const mock = createMockEngine();
  const parent = document.createElement("div");
  document.body.append(parent);
  const view = new EditorView({ doc, parent, extensions: [kakouneWasm({ engine: mock.engine, ...options })] });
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
