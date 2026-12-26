import CodeMirror from "codemirror";
import type { KakouneEngine, KakouneSessionEvent, SessionOptions } from "kakoune-wasm";

jest.mock("kakoune-wasm", () => ({
  KakouneEngine: class {},
  ...jest.requireActual("../../kakoune-wasm/src/keys"),
  ...jest.requireActual("../../kakoune-wasm/src/faces"),
}));

import { KAKOUNE_SYNC_ORIGIN, kakouneSession, kakouneWasm } from "../src/wasm";

interface MockSession {
  id: number;
  isClosed: boolean;
  keys: jest.Mock;
  paste: jest.Mock;
  resize: jest.Mock;
  replace: jest.Mock;
  select: jest.Mock;
  exec: jest.Mock;
  close: jest.Mock;
  pendingEvents: KakouneSessionEvent[];
  flush: jest.Mock;
  emit: (event: KakouneSessionEvent) => void;
}

function createMockEngine() {
  const sessions: MockSession[] = [];
  const busyListeners = new Set<(busy: boolean) => void>();
  let shellBusy = false;

  const engine = {
    get shellBusy() {
      return shellBusy;
    },
    onShellBusy(listener: (busy: boolean) => void) {
      busyListeners.add(listener);
      return () => busyListeners.delete(listener);
    },
    open(options: SessionOptions) {
      const session: MockSession = {
        id: sessions.length,
        isClosed: false,
        keys: jest.fn().mockResolvedValue(undefined),
        paste: jest.fn().mockResolvedValue(undefined),
        resize: jest.fn().mockResolvedValue(undefined),
        replace: jest.fn().mockResolvedValue(undefined),
        select: jest.fn().mockResolvedValue(undefined),
        exec: jest.fn().mockResolvedValue(undefined),
        close: jest.fn(() => {
          session.isClosed = true;
        }),
        pendingEvents: [],
        flush: jest.fn(() => session.pendingEvents.splice(0).forEach((event) => session.emit(event))),
        emit: (event) => {
          if (event.exit !== undefined) session.close();
          options.onEvent(event);
        },
      };
      sessions.push(session);
      return session;
    },
    setBusy(next: boolean) {
      shellBusy = next;
      busyListeners.forEach((l) => l(next));
    },
    sessions,
    openCalls: [] as SessionOptions[],
  };

  const origOpen = engine.open.bind(engine);
  engine.open = (options: SessionOptions) => {
    engine.openCalls.push(options);
    return origOpen(options);
  };

  return engine as typeof engine & { asEngine: KakouneEngine };
}

function createEditor(doc: string, options: CodeMirror.EditorConfiguration = {}) {
  const textarea = document.createElement("textarea");
  textarea.value = doc;
  document.body.appendChild(textarea);
  return CodeMirror.fromTextArea(textarea, options);
}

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
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("kakouneWasm (CodeMirror 5)", () => {
  it("opens a Kakoune session with initial text and buffer name", () => {
    const mock = createMockEngine();
    const cm = createEditor("hello\nworld");

    const handle = kakouneWasm(cm, {
      engine: mock as unknown as KakouneEngine,
      bufferName: "notes.md",
    });

    expect(mock.openCalls).toHaveLength(1);
    expect(mock.openCalls[0].text).toBe("hello\nworld");
    expect(mock.openCalls[0].name).toBe("notes.md");
    expect(kakouneSession(cm)).toBe(handle.session);
    expect(cm.getWrapperElement().classList.contains("cm-kakoune-wasm")).toBe(true);
    expect(cm.getWrapperElement().dataset.kakouneMode).toBe("select");
    expect(cm.getWrapperElement().dataset.kakouneWasmMode).toBe("normal");
    handle.destroy();
  });

  it("hands commands that leave the buffer to onCommand, and refuses them without one", () => {
    const mock = createMockEngine();
    const cm = createEditor("abc");
    const quit = { name: "quit" as const, force: true, args: [] };
    kakouneWasm(cm, { engine: mock as unknown as KakouneEngine });
    expect(mock.openCalls[0].onCommand!(quit)).toBe(false);

    const onCommand = jest.fn(() => true);
    const handle = kakouneWasm(cm, { engine: mock as unknown as KakouneEngine, onCommand });
    expect(mock.openCalls[1].onCommand!(quit)).toBe(true);
    expect(onCommand).toHaveBeenCalledWith(quit, cm);
    handle.destroy();
  });

  describe("errors", () => {
    /** An engine that can't open sessions. */
    const failing = () => {
      const mock = createMockEngine();
      const { open } = mock;
      const state = { failing: true };
      mock.open = (options) => {
        const session = open(options);
        if (!state.failing) return session;
        const error = new Error("no session");
        void Promise.resolve().then(() => options.onError!(error));
        return Object.assign(session, { isClosed: true, error });
      };
      return { mock, engine: mock as unknown as KakouneEngine, state };
    };
    const isPlain = (cm: CodeMirror.Editor) => {
      const wrapper = cm.getWrapperElement();
      expect(wrapper.className).not.toMatch(/kakoune/);
      expect(wrapper.querySelector("[class*=kakoune]")).toBeNull();
      expect({ ...wrapper.dataset }).toEqual({});
      expect(cm.getOption("selectionsMayTouch")).toBe(false);
      expect(kakouneSession(cm)).toBeNull();
      const event = new KeyboardEvent("keydown", { key: "x", bubbles: true, cancelable: true });
      cm.getInputField().dispatchEvent(event);
      expect(event.defaultPrevented).toBe(false);
    };

    it("leaves a plain editor and throws when a session can't open", async () => {
      const { engine } = failing();
      const cm = createEditor("abc");
      const log = jest.spyOn(console, "error").mockImplementation(() => {});
      expect(() => kakouneWasm(cm, { engine })).toThrow("no session");
      isPlain(cm);
      await Promise.resolve();
      expect(log).not.toHaveBeenCalled();
    });

    it("tells onError instead, once", async () => {
      const { engine } = failing();
      const cm = createEditor("abc");
      const onError = jest.fn();
      const handle = kakouneWasm(cm, { engine, onError });
      await Promise.resolve();
      expect(onError.mock.calls).toEqual([[new Error("no session"), cm]]);
      expect(handle.session).toBeNull();
      isPlain(cm);
    });

    it("leaves a plain editor when Kakoune fails later", async () => {
      const { mock, engine, state } = failing();
      state.failing = false;
      const cm = createEditor("abc");
      const onError = jest.fn(() => isPlain(cm));
      kakouneWasm(cm, { engine, onError });
      cm.replaceRange("x", { line: 0, ch: 0 });
      mock.sessions[0].isClosed = true;
      mock.openCalls[0].onError!(new Error("trap"));
      expect(onError.mock.calls).toEqual([[new Error("trap"), cm]]);
      expect(onError.mock.results[0].type).toBe("return");
      expect(cm.getValue()).toBe("xabc");

      // Also in a session that replaces one that quit.
      state.failing = false;
      const log = jest.spyOn(console, "error").mockImplementation(() => {});
      kakouneWasm(cm, { engine });
      state.failing = true;
      mock.sessions[1].emit({ exit: 0 });
      await new Promise((r) => setTimeout(r));
      expect(log.mock.calls.map(([, e]) => (e as Error).message)).toEqual(["no session"]);
      isPlain(cm);
    });

    it("goes on when a callback of the host throws", () => {
      const mock = createMockEngine();
      const cm = createEditor("abc");
      const log = jest.spyOn(console, "error").mockImplementation(() => {});
      const fail = () => {
        throw new Error("host");
      };
      const handle = kakouneWasm(cm, { engine: mock as unknown as KakouneEngine, onSelectionChange: fail, onModeChange: fail });
      mock.sessions[0].emit({ changes: [[0, 1, "xabc\n"]], selections: { main: 0, ranges: [[0, 1, 0, 1]] }, mode: "insert" });
      expect(cm.getValue()).toBe("xabc");
      expect(cm.getCursor()).toMatchObject({ line: 0, ch: 2 });
      expect(handle.mode).toBe("insert");
      expect(log).toHaveBeenCalledTimes(2);
      handle.destroy();
    });
  });

  it("types the characters that need Option on a Mac, where text is typed", () => {
    const platform = jest.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const mock = createMockEngine();
    const cm = createEditor("abc");
    const handle = kakouneWasm(cm, { engine: mock as unknown as KakouneEngine });
    const [session] = mock.sessions;
    const press = () => cm.getInputField().dispatchEvent(
      new KeyboardEvent("keydown", { key: "|", code: "Digit7", altKey: true, bubbles: true, cancelable: true }),
    );
    for (const mode of ["insert", "prompt", "next-key[find]", "normal"]) {
      session.emit({ mode });
      press();
    }
    expect(session.keys.mock.calls).toEqual([["|"], ["|"], ["|"], ["<a-7>"]]);
    platform.mockRestore();
    handle.destroy();
  });

  it("forwards keydown, paste, and beforeinput events to Kakoune", () => {
    const mock = createMockEngine();
    const cm = createEditor("abc");
    const handle = kakouneWasm(cm, { engine: mock as unknown as KakouneEngine });
    const session = mock.sessions[0];
    const input = cm.getInputField();

    const charEvent = new KeyboardEvent("keydown", { key: "w", bubbles: true, cancelable: true });
    input.dispatchEvent(charEvent);
    expect(charEvent.defaultPrevented).toBe(true);
    expect(session.keys).toHaveBeenCalledWith("w");

    const ltEvent = new KeyboardEvent("keydown", { key: "<", bubbles: true, cancelable: true });
    input.dispatchEvent(ltEvent);
    expect(session.keys).toHaveBeenCalledWith("<lt>");

    const ctrlEvent = new KeyboardEvent("keydown", { key: "r", ctrlKey: true, bubbles: true, cancelable: true });
    input.dispatchEvent(ctrlEvent);
    expect(session.keys).toHaveBeenCalledWith("<c-r>");

    // IME composition should pass through to CodeMirror.
    const imeEvent = new KeyboardEvent("keydown", { key: "a", keyCode: 229, bubbles: true, cancelable: true });
    input.dispatchEvent(imeEvent);
    expect(imeEvent.defaultPrevented).toBe(false);

    // Virtual keyboard beforeinput.
    const beforeInput = new Event("beforeinput", { bubbles: true, cancelable: true }) as InputEvent;
    Object.defineProperties(beforeInput, {
      inputType: { value: "insertText" },
      data: { value: "hi" },
      isComposing: { value: false },
    });
    input.dispatchEvent(beforeInput);
    expect(beforeInput.defaultPrevented).toBe(true);
    expect(session.keys).toHaveBeenCalledWith("hi");

    handle.destroy();
  });

  it("puts an edit in the right place when Kakoune's last changes have yet to arrive", () => {
    const mock = createMockEngine();
    const cm = createEditor("one\ntwo\nend");
    const handle = kakouneWasm(cm, { engine: mock as unknown as KakouneEngine });
    const [session] = mock.sessions;
    // Another editor of the engine gets its events first, and its host edits this one.
    session.pendingEvents.push({ changes: [[0, 1, ""]], selections: { main: 0, ranges: [[0, 0, 0, 0]] } });
    cm.operation(() => {
      cm.replaceRange("+log", { line: 0, ch: 0 });
      cm.replaceRange("E\n", { line: 2, ch: 0 }, { line: 2, ch: 1 });
    });
    expect(cm.getValue()).toBe("+logtwo\nE\nnd");
    expect(session.replace.mock.calls).toEqual([[0, 0, 0, 0, "+log"], [1, 0, 1, 1, "E\n"]]);
    handle.destroy();
  });

  it("sends Kakoune the edits that the host makes in a callback", () => {
    for (const callback of ["onModeChange", "onSelectionChange"]) {
      const mock = createMockEngine();
      const cm = createEditor("abc");
      const handle = kakouneWasm(cm, {
        engine: mock as unknown as KakouneEngine,
        [callback]: () => cm.replaceRange("!", { line: 0, ch: 1 }),
      });
      const [session] = mock.sessions;
      session.emit({ changes: [[0, 1, "xabc\n"]], selections: { main: 0, ranges: [[0, 1, 0, 1]] }, mode: "insert" });
      expect(cm.getValue()).toBe("x!abc");
      expect(session.replace.mock.calls).toEqual([[0, 1, 0, 1, "!"]]);
      handle.destroy();
    }
  });

  it("types characters of AltGr", () => {
    jest.spyOn(navigator, "platform", "get").mockReturnValue("Win32");
    const mock = createMockEngine();
    const cm = createEditor("");
    const handle = kakouneWasm(cm, { engine: mock as unknown as KakouneEngine });
    const { sessions } = mock;
    const init = { key: "@", code: "KeyQ", ctrlKey: true, altKey: true, modifierAltGraph: true, bubbles: true, cancelable: true };
    cm.getInputField().dispatchEvent(new KeyboardEvent("keydown", init as KeyboardEventInit));
    expect(sessions[0].keys.mock.calls).toEqual([["@"]]);
    handle.destroy();
  });

  it("scrolls for the user's own input only", () => {
    const mock = createMockEngine();
    const cm = createEditor("one\ntwo");
    const handle = kakouneWasm(cm, { engine: mock as unknown as KakouneEngine });
    const { sessions } = mock;
    const scroll = jest.spyOn(cm, "scrollIntoView");
    const selections = { main: 0, ranges: [[1, 0, 1, 0]] as [number, number, number, number][] };
    sessions[0].emit({ selections });
    expect(scroll).not.toHaveBeenCalled();
    sessions[0].emit({ selections, input: true });
    expect(scroll).toHaveBeenCalledTimes(1);
    handle.destroy();
  });

  it("mirrors changes, selections, mode, and renders marks without echoing back", () => {
    const mock = createMockEngine();
    const onModeChange = jest.fn();
    const cm = createEditor("hello world");
    const handle = kakouneWasm(cm, {
      engine: mock as unknown as KakouneEngine,
      onModeChange,
    });
    const session = mock.sessions[0];

    session.emit({
      changes: [[0, 1, "HELLO world\n"]],
      selections: { main: 0, ranges: [[0, 0, 0, 4]] },
      mode: "insert",
    });

    expect(cm.getValue()).toBe("HELLO world");
    expect(cm.listSelections()[0].anchor).toEqual({ line: 0, ch: 0 });
    expect(cm.listSelections()[0].head).toEqual({ line: 0, ch: 5 });
    expect(onModeChange).toHaveBeenCalledWith("insert", cm);
    expect(cm.getWrapperElement().dataset.kakouneMode).toBe("insert");
    expect(cm.getWrapperElement().dataset.kakouneWasmMode).toBe("insert");
    expect(cm.getDoc().getAllMarks().length).toBeGreaterThanOrEqual(2);
    expect(session.replace).not.toHaveBeenCalled();
    expect(session.select).not.toHaveBeenCalled();

    handle.destroy();
    expect(cm.getDoc().getAllMarks()).toHaveLength(0);
  });

  it("forwards edits made through CodeMirror back to Kakoune", () => {
    const mock = createMockEngine();
    const cm = createEditor("hello");
    const handle = kakouneWasm(cm, { engine: mock as unknown as KakouneEngine });
    const session = mock.sessions[0];

    cm.getDoc().replaceRange("!", { line: 0, ch: 5 }, { line: 0, ch: 5 }, "+input");

    expect(session.replace).toHaveBeenCalledWith(0, 5, 0, 5, "!");
    handle.destroy();
  });

  it("renders status line, prompt menu, and info box UI messages", () => {
    const mock = createMockEngine();
    const onUIMessage = jest.fn();
    const cm = createEditor("hello");
    const handle = kakouneWasm(cm, {
      engine: mock as unknown as KakouneEngine,
      onUIMessage,
    });
    const session = mock.sessions[0];
    const wrapper = cm.getWrapperElement();
    const defaultFace = { fg: "default", bg: "default", attributes: [] };

    const msg: KakouneSessionEvent["ui"] = {
      method: "draw_status",
      params: [
        [{ face: defaultFace, contents: ":" }],
        [{ face: defaultFace, contents: "echo" }],
        0,
        [{ face: defaultFace, contents: "normal" }],
        defaultFace,
      ],
    };
    session.emit({ ui: msg });
    expect(onUIMessage).toHaveBeenCalledWith(msg, cm);
    expect(wrapper.querySelector(".cm-kakoune-status-left")?.textContent).toBe(":echo");
    expect(wrapper.querySelector(".cm-kakoune-status-right")?.textContent).toBe("normal");

    const promptMenu = wrapper.querySelector<HTMLElement>(".cm-kakoune-prompt-menu")!;
    session.emit({
      ui: {
        method: "menu_show",
        params: [
          [[{ face: defaultFace, contents: "echo" }]],
          { line: 0, column: 0 },
          defaultFace,
          defaultFace,
          "prompt",
        ],
      },
    });
    expect(promptMenu.hidden).toBe(false);
    expect(promptMenu.textContent).toContain("echo");

    session.emit({ ui: { method: "menu_hide", params: [] } });
    expect(promptMenu.hidden).toBe(true);

    const info = wrapper.querySelector<HTMLElement>(".cm-kakoune-info")!;
    session.emit({
      ui: {
        method: "info_show",
        params: [
          [{ face: defaultFace, contents: "Title" }],
          [[{ face: defaultFace, contents: "Body" }]],
          { line: 0, column: 0 },
          defaultFace,
          "modal",
        ],
      },
    });
    expect(info.hidden).toBe(false);
    expect(info.textContent).toContain("Title");
    expect(info.textContent).toContain("Body");

    session.emit({ ui: { method: "info_hide", params: [] } });
    expect(info.hidden).toBe(true);

    handle.destroy();
  });

  it("refuses host edits while shellBusy is true but allows mirrored Kakoune updates", async () => {
    const mock = createMockEngine();
    const cm = createEditor("hello");
    const handle = kakouneWasm(cm, { engine: mock as unknown as KakouneEngine });
    const session = mock.sessions[0];

    mock.setBusy(true);
    await Promise.resolve();
    expect(handle.shellBusy).toBe(true);
    expect(cm.getWrapperElement().hasAttribute("data-kakoune-shell-busy")).toBe(true);

    // Host edit is blocked.
    cm.getDoc().replaceRange("x", { line: 0, ch: 0 }, { line: 0, ch: 0 }, "+input");
    expect(cm.getValue()).toBe("hello");
    expect(session.replace).not.toHaveBeenCalled();

    // Mirrored edit from Kakoune is still applied.
    session.emit({ changes: [[0, 1, "from-kak\n"]] });
    expect(cm.getValue()).toBe("from-kak");

    // Direct sync origin is also allowed.
    cm.getDoc().replaceRange("!", { line: 0, ch: 8 }, { line: 0, ch: 8 }, KAKOUNE_SYNC_ORIGIN);
    expect(cm.getValue()).toBe("from-kak!");

    mock.setBusy(false);
    await Promise.resolve();
    expect(handle.shellBusy).toBe(false);
    expect(cm.getWrapperElement().hasAttribute("data-kakoune-shell-busy")).toBe(false);

    handle.destroy();
  });

  it("restarts the session when Kakoune exits (:q)", async () => {
    const mock = createMockEngine();
    const cm = createEditor("hello");
    const handle = kakouneWasm(cm, { engine: mock as unknown as KakouneEngine });
    cm.setCursor({ line: 0, ch: 2 });

    mock.sessions[0].emit({ exit: 0 });
    expect(handle.session).toBeNull();

    await Promise.resolve();
    expect(mock.sessions).toHaveLength(2);
    expect(handle.session).toBe(mock.sessions[1]);
    expect(mock.sessions[1].select).toHaveBeenCalledWith([[0, 2, 0, 2]], 0);

    handle.destroy();
  });

  it("pastes line breaks the way CodeMirror does", () => {
    const mock = createMockEngine();
    const cm = createEditor("abc");
    const handle = kakouneWasm(cm, { engine: mock as unknown as KakouneEngine });
    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(paste, "clipboardData", { value: { getData: () => "one\r\ntwo\rthree" } });
    cm.getInputField().dispatchEvent(paste);
    expect(mock.sessions[0].paste).toHaveBeenCalledWith("one\ntwo\nthree");
    handle.destroy();
  });

  it("restores the previous keyMap and removes UI on destroy", () => {
    const mock = createMockEngine();
    (CodeMirror as unknown as { keyMap: Record<string, object> }).keyMap.customTest = {};
    const cm = createEditor("hello", { keyMap: "customTest" });
    const handle = kakouneWasm(cm, { engine: mock as unknown as KakouneEngine });

    expect(cm.getOption("keyMap")).toBe("default");
    expect(cm.getWrapperElement().querySelector(".cm-kakoune-panel")).not.toBeNull();

    handle.destroy();

    expect(cm.getOption("keyMap")).toBe("customTest");
    expect(cm.getWrapperElement().querySelector(".cm-kakoune-panel")).toBeNull();
    expect(cm.getWrapperElement().classList.contains("cm-kakoune-wasm")).toBe(false);
    expect(kakouneSession(cm)).toBeNull();
    expect(mock.sessions[0].close).toHaveBeenCalled();
  });

  describe("status line placement", () => {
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

    it("mounts the status line in statusParent and keeps menus in the editor", () => {
      const mock = createMockEngine();
      const bar = document.createElement("div");
      document.body.append(bar);
      const cm = createEditor("hello");
      const handle = kakouneWasm(cm, { engine: mock as unknown as KakouneEngine, statusParent: bar });
      const wrapper = cm.getWrapperElement();

      mock.sessions[0].emit({ ui: drawStatus });

      const status = bar.querySelector(".cm-kakoune-status");
      expect(status?.classList.contains("cm-kakoune-status-detached")).toBe(true);
      expect(bar.querySelector(".cm-kakoune-status-left")?.textContent).toBe(":ec");
      expect(wrapper.querySelector(".cm-kakoune-status")).toBeNull();
      expect(wrapper.querySelector(".cm-kakoune-prompt-menu")).not.toBeNull();
      expect(wrapper.querySelector(".cm-kakoune-info")).not.toBeNull();

      handle.destroy();
      expect(bar.querySelector(".cm-kakoune-status")).toBeNull();
    });

    it("hands draw_status to renderStatus instead of drawing it", () => {
      const mock = createMockEngine();
      const renderStatus = jest.fn();
      const cm = createEditor("hello");
      const handle = kakouneWasm(cm, { engine: mock as unknown as KakouneEngine, renderStatus });

      mock.sessions[0].emit({ ui: drawStatus });

      expect(renderStatus).toHaveBeenCalledTimes(1);
      const [status, editor] = renderStatus.mock.calls[0];
      expect(editor).toBe(cm);
      expect(status.left.textContent).toBe(":ec");
      expect(status.right.textContent).toBe("notes.md 1:1 3 sels - prompt");
      expect(status.cursorPos).toBe(2);
      expect(status.modeLine).toEqual(drawStatus!.params[3]);
      expect(document.querySelector(".cm-kakoune-status")).toBeNull();
      expect(cm.getWrapperElement().querySelector(".cm-kakoune-prompt-menu")).not.toBeNull();

      handle.destroy();
    });
  });

  it("reports Kakoune's selections and keeps touching selections apart", () => {
    const mock = createMockEngine();
    const onSelectionChange = jest.fn();
    const cm = createEditor("abc");
    expect(cm.getOption("selectionsMayTouch")).toBe(false);
    const handle = kakouneWasm(cm, { engine: mock as unknown as KakouneEngine, onSelectionChange });
    expect(cm.getOption("selectionsMayTouch")).toBe(true);

    // `%s.<ret>`: one selection per character, each touching the next.
    const selections = { main: 2, ranges: [[0, 0, 0, 0], [0, 1, 0, 1], [0, 2, 0, 2]] as [number, number, number, number][] };
    mock.sessions[0].emit({ selections });

    expect(onSelectionChange).toHaveBeenCalledWith(selections, cm);
    expect(handle.selections).toEqual(selections);
    expect(cm.listSelections()).toHaveLength(3);
    expect(mock.sessions[0].select).not.toHaveBeenCalled();

    handle.destroy();
    expect(cm.getOption("selectionsMayTouch")).toBe(false);
  });

  describe("UI surfaces", () => {
    const face = { fg: "default", bg: "default", attributes: [] };
    const line = (contents: string) => [{ face, contents }];
    const infoShow = (style: string): KakouneSessionEvent["ui"] => ({
      method: "info_show",
      params: [line("Title"), [line("Body")], { line: 0, column: 0 }, face, style],
    });

    it("lets the host theme default-colored surfaces through CSS variables", () => {
      const mock = createMockEngine();
      const cm = createEditor("hello");
      const handle = kakouneWasm(cm, { engine: mock as unknown as KakouneEngine });
      const wrapper = cm.getWrapperElement();
      const session = mock.sessions[0];

      session.emit({ ui: { method: "draw_status", params: [line(":"), line("x"), 1, line("normal"), face] } });
      session.emit({ ui: infoShow("modal") });

      for (const cls of ["cm-kakoune-status", "cm-kakoune-info"]) {
        const surface = wrapper.querySelector<HTMLElement>(`.${cls}`)!;
        expect(surface.style.background).toBe("var(--kak-face-bg, transparent)");
        expect(surface.style.color).toBe("var(--kak-face-fg, inherit)");
      }
      // Text inside a surface shows the surface's colors instead of painting them again.
      const span = wrapper.querySelector<HTMLElement>(".cm-kakoune-info span")!;
      expect(span.style.background).toBe("transparent");
      handle.destroy();
    });

    it("places prompt and modal info boxes above the panel's real top edge", () => {
      const mock = createMockEngine();
      const cm = createEditor("hello");
      const handle = kakouneWasm(cm, { engine: mock as unknown as KakouneEngine });
      const wrapper = cm.getWrapperElement();
      const panel = wrapper.querySelector<HTMLElement>(".cm-kakoune-panel")!;
      // A 30px high panel with a 25px host element below it.
      jest.spyOn(wrapper, "getBoundingClientRect").mockReturnValue(rect({ top: 0, bottom: 400 }));
      jest.spyOn(panel, "getBoundingClientRect").mockReturnValue(rect({ top: 345, bottom: 375 }));

      mock.sessions[0].emit({ ui: infoShow("prompt") });

      expect(wrapper.querySelector<HTMLElement>(".cm-kakoune-info")!.style.bottom).toBe("55px");
      handle.destroy();
    });

    it("lays out the prompt menu with the menu's own character width", () => {
      const mock = createMockEngine();
      const cm = createEditor("hello");
      const handle = kakouneWasm(cm, { engine: mock as unknown as KakouneEngine });
      const wrapper = cm.getWrapperElement();
      Object.defineProperty(wrapper, "clientWidth", { configurable: true, value: 700 });
      stubCh(10);

      const items = Array.from({ length: 30 }, (_, i) => line(`cmd${i % 10}`));
      mock.sessions[0].emit({ ui: { method: "menu_show", params: [items, { line: 0, column: 0 }, face, face, "prompt"] } });

      // Items are 4 chars + 2: 700px / (10px * 6) = 11 columns.
      expect(wrapper.querySelector<HTMLElement>(".cm-kakoune-prompt-menu")!.style.gridTemplateColumns).toBe("repeat(11, 6ch)");
      handle.destroy();
    });
  });
});
