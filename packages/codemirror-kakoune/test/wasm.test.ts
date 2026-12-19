import { EditorView } from "@codemirror/view";
import type { KakouneEngine, KakouneSessionEvent, SessionOptions } from "kakoune-wasm";

jest.mock("kakoune-wasm", () => ({
  KakouneEngine: class {},
  charKey: (ch: string) => ch,
  keyFromEvent: () => undefined,
  faceStyle: () => ({}),
}));

import { kakouneModeField, kakouneSelectionsField, kakouneWasm, type KakouneWasmOptions } from "../src/wasm";

interface MockSession {
  emit: (event: KakouneSessionEvent) => void;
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

afterEach(() => {
  document.body.innerHTML = "";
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
