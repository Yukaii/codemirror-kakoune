// Embedding API: one headless Kakoune server, one session per host editor.
//
// A session is a Kakoune client with its own scratch buffer. The host sends
// keys (and its own edits/selections), Kakoune reports back buffer changes,
// selections, mode and UI messages (status line, menus, info boxes). Like
// separate `kak -c` clients, sessions share registers, options and hooks.

import { loadKakouneModule, withCString, type KakouneModule, type LoadOptions } from "./module.js";

/** A Kakoune color: "default", a named terminal color, "#rrggbb" or "rgba:rrggbbaa". */
export type KakouneColor = string;
export interface KakouneFace { fg: KakouneColor; bg: KakouneColor; underline?: KakouneColor; attributes: string[] }
export interface KakouneAtom { face: KakouneFace; contents: string }
export type KakouneLine = KakouneAtom[];

/** A JSON UI message (see Kakoune's doc/json_ui.asciidoc). `draw` is never sent. */
export interface KakouneUIMessage { method: string; params: unknown[] }

/**
 * A line based change: replace `removed` lines starting at `line` (in the
 * document as it was before this event) with `text` (whole lines, each
 * ending in "\n").
 */
export type KakouneLineChange = [line: number, removed: number, text: string];

/** Inclusive selection: [anchorLine, anchorCol, cursorLine, cursorCol], 0-based, UTF-16 columns. */
export type KakouneRange = [number, number, number, number];

export interface KakouneSelections { main: number; ranges: KakouneRange[] }

export interface KakouneSessionEvent {
  changes?: KakouneLineChange[];
  selections?: KakouneSelections;
  /** Name of the active input mode: "normal", "insert", "prompt", "menu", "next-key"... */
  mode?: string;
  ui?: KakouneUIMessage;
  /** The client quit (e.g. `:q`); the session is dead. */
  exit?: number;
}

export interface EngineOptions extends LoadOptions {
  /** Source the bundled kakrc (colorschemes, filetypes, ...). Default false. */
  kakrc?: boolean;
  /** Kakoune commands run once at start up, e.g. "set-option global tabstop 4". */
  config?: string;
  /**
   * Contents of the user kakrc (`~/.config/kak/kakrc`), sourced after the
   * bundled one. Needs `kakrc: true`. Use {@link checkKakrc} to turn a desktop
   * kakrc into one that works here.
   */
  userKakrc?: string;
}

export interface SessionOptions {
  /** Initial content. A trailing newline is added (Kakoune buffers always end with one). */
  text: string;
  /** Buffer name; defaults to *codemirror-N*. Use a file-like name to trigger filetype hooks. */
  name?: string;
  rows?: number;
  cols?: number;
  onEvent: (event: KakouneSessionEvent) => void;
}

export class KakouneEngine {
  private readonly sessions = new Map<number, KakouneSession>();
  private tickQueued = false;
  private disposed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  private constructor(readonly module: KakouneModule) {
    module.onKakouneBridgeEvent = (id, json) => {
      this.sessions.get(id)?.dispatch(JSON.parse(json) as KakouneSessionEvent);
    };
  }

  /** Load the WebAssembly module and start a headless Kakoune server. */
  static async load(options: EngineOptions = {}): Promise<KakouneEngine> {
    const mod = await loadKakouneModule(options);
    const configDir = `${mod.ENV.HOME ?? "/home/web_user"}/.config/kak`;
    mod.FS.mkdirTree(configDir);
    if (options.userKakrc !== undefined) mod.FS.writeFile(`${configDir}/kakrc`, options.userKakrc);
    const args = ["-ui", "json", "-d", "-s", "browser"];
    if (!options.kakrc) args.push("-n");
    // Inline completion menus would be drawn by the host; keep them to prompts by default.
    args.push("-E", ["set-option global autocomplete prompt", options.config ?? ""].join("\n"));
    const status = mod.callMain(args);
    if (status !== 0) throw new Error(`Kakoune failed to start (status ${status})`);
    return new KakouneEngine(mod);
  }

  /** Open a new session (Kakoune client + buffer). */
  open(options: SessionOptions): KakouneSession {
    const mod = this.module;
    // Kakoune's last line always ends with "\n"; the host document's does not
    // (a host doc "a\n" has two lines, "a" and ""), so one is always added.
    const text = options.text + "\n";
    const id = withCString(mod, options.name ?? "", (name) =>
      withCString(mod, text, (content) =>
        mod._kak_bridge_open(name, content, options.rows ?? 24, options.cols ?? 80)));
    if (id < 0) throw new Error("Kakoune could not open a session");
    const session = new KakouneSession(this, id, options.onEvent);
    this.sessions.set(id, session);
    this.scheduleTick();
    return session;
  }

  /** @internal */
  forget(id: number) {
    this.sessions.delete(id);
  }

  /**
   * Run Kakoune's main loop soon. Batched in a microtask so that events are
   * never delivered re-entrantly (e.g. inside a CodeMirror update).
   */
  scheduleTick() {
    if (this.tickQueued || this.disposed) return;
    this.tickQueued = true;
    queueMicrotask(this.tick);
  }

  /**
   * Close every session and stop running Kakoune's main loop. The engine
   * can't be used afterwards (the WebAssembly memory is freed once unreferenced).
   */
  dispose() {
    for (const session of [...this.sessions.values()]) session.close();
    this.disposed = true;
    clearTimeout(this.timer);
  }

  private tick = () => {
    this.tickQueued = false;
    clearTimeout(this.timer);
    if (this.disposed) return;
    const next = this.module._kak_tick();
    // Wake up for Kakoune's own timers (idle hooks, autoinfo delay, ...).
    if (next >= 0) this.timer = setTimeout(this.tick, Math.max(next, 1));
  };
}

export class KakouneSession {
  private closed = false;

  /** @internal */
  constructor(private readonly engine: KakouneEngine, readonly id: number, private readonly onEvent: (event: KakouneSessionEvent) => void) {}

  /** @internal */
  dispatch(event: KakouneSessionEvent) {
    if (this.closed) return;
    if (event.exit !== undefined) this.close();
    this.onEvent(event);
  }

  get isClosed() {
    return this.closed;
  }

  private call(fn: (mod: KakouneModule) => void) {
    if (this.closed) return;
    fn(this.engine.module);
    this.engine.scheduleTick();
  }

  /** Send keys in Kakoune notation: "x", "<a-s>", "<c-r>", "<lt>", "<ret>"... */
  keys(...keys: string[]) {
    this.call((m) => withCString(m, keys.join(""), (p) => m._kak_bridge_keys(this.id, p)));
  }

  /** Paste text the way a terminal would (bracketed paste). */
  paste(text: string) {
    this.call((m) => withCString(m, text, (p) => m._kak_bridge_paste(this.id, p)));
  }

  resize(rows: number, cols: number) {
    this.call((m) => m._kak_bridge_resize(this.id, rows, cols));
  }

  /** Apply an edit the host already made to its own document (end exclusive). */
  replace(fromLine: number, fromCol: number, toLine: number, toCol: number, text: string) {
    this.call((m) => withCString(m, text, (p) => m._kak_bridge_replace(this.id, fromLine, fromCol, toLine, toCol, p)));
  }

  /** Replace Kakoune's selections (inclusive ranges). */
  select(ranges: KakouneRange[], main = 0) {
    if (ranges.length === 0) return;
    this.call((m) => {
      const ptr = m._malloc(ranges.length * 16);
      try {
        m.HEAP32.set(ranges.flat(), ptr >> 2);
        m._kak_bridge_select(this.id, ptr, ranges.length, main);
      } finally {
        m._free(ptr);
      }
    });
  }

  /** Execute Kakoune commands in this session's context. */
  exec(command: string) {
    this.call((m) => withCString(m, command, (p) => m._kak_bridge_exec(this.id, p)));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.engine.module._kak_bridge_close(this.id);
    this.engine.forget(this.id);
  }
}
