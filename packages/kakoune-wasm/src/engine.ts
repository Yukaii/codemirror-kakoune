// Embedding API: one headless Kakoune server, one session per host editor.
//
// A session is a Kakoune client with its own scratch buffer. The host sends
// keys (and its own edits/selections), Kakoune reports back buffer changes,
// selections, mode and UI messages (status line, menus, info boxes). Like
// separate `kak -c` clients, sessions share registers, options and hooks.
//
// With a shell (`KakouneEngine.load({ shell })`), Kakoune runs on the JSPI
// build: a call into it can suspend while a shell command runs, so calls are
// queued and run one at a time, in order, and the host's editors should not
// change the document until the shell is done (see `onShellBusy`).

import {
  HOST_SCRIPT,
  homeCommand,
  hostCommands,
  openHostDevice,
  quoteKakoune,
  sessionScript,
  type HostMessage,
  type KakouneHostCommand,
} from "./host.js";
import { loadKakouneModule, type KakouneModule, type KakouneShell, type LoadOptions } from "./module.js";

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

export interface EngineOptions extends Omit<LoadOptions, "shell"> {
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
  /**
   * Run %sh{}, |, ! and $ with this (e.g. {@link shellFromExec} over a Linux
   * VM). Uses the JSPI build, so check {@link shellSupported} first, and pass
   * `shellBuild: () => import("kakoune-wasm/shell")` too.
   */
  shell?: KakouneShell;
}

export interface SessionOptions {
  /** Initial content. A trailing newline is added (Kakoune buffers always end with one). */
  text: string;
  /** Buffer name; defaults to *codemirror-N*. Use a file-like name to trigger filetype hooks. */
  name?: string;
  rows?: number;
  cols?: number;
  onEvent: (event: KakouneSessionEvent) => void;
  /**
   * Gets the commands that would write, leave or replace the buffer (`:w`,
   * `:q`, `:e`, `:b`...), which then do nothing in Kakoune. Return false for
   * one the host does not support: Kakoune shows an error. The session also
   * stays on its buffer when something else (`ga`, a script) displays another.
   *
   * Without it these commands are Kakoune's own: `:q` ends the session, and
   * `:e` leaves it on a buffer the host does not see.
   */
  onCommand?: (command: KakouneHostCommand) => boolean | void;
  /**
   * The host owns undo: normal mode `u`, `U`, `<c-k>` and `<c-j>` call this
   * instead of using Kakoune's undo tree. Return false when there was nothing
   * to undo or redo. A kakrc can map other keys to
   * `: kakoune-host undo<ret>` and `: kakoune-host redo<ret>`.
   */
  onUndo?: (kind: "undo" | "redo") => boolean | void;
}

type MaybePromise<T> = T | Promise<T>;

/** `fn(value)`, once `value` is there. */
function then<T, U>(value: MaybePromise<T>, fn: (value: T) => MaybePromise<U>): MaybePromise<U> {
  return value instanceof Promise ? value.then(fn) : fn(value);
}

/**
 * Call `fn` with malloc'ed UTF-8 copies of `strs`, freed once it is done:
 * after the Promise settles on the shell build, where the call can suspend.
 */
function withCStrings<T>(mod: KakouneModule, strs: string[], fn: (...ptrs: number[]) => MaybePromise<T>): MaybePromise<T> {
  const ptrs = strs.map((s) => mod.stringToNewUTF8(s));
  const free = () => ptrs.forEach((p) => mod._free(p));
  let result: MaybePromise<T>;
  try {
    result = fn(...ptrs);
  } catch (e) {
    free();
    throw e;
  }
  if (result instanceof Promise) return result.finally(free);
  free();
  return result;
}

export class KakouneEngine {
  private readonly sessions = new Map<number, KakouneSession>();
  private tickQueued = false;
  private disposed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The last queued call, while calls are pending (shell build only). */
  private tail: Promise<unknown> | null = null;
  /** A session whose open call is running (its id isn't known yet). */
  private opening: KakouneSession | null = null;
  private shellCalls = 0;
  /** Messages for the host, handled once Kakoune has reported what it did before them. */
  private hostMessages: HostMessage[] = [];
  private readonly busyListeners = new Set<(busy: boolean) => void>();

  private constructor(readonly module: KakouneModule, readonly hasShell: boolean) {
    module.onKakouneBridgeEvent = (id, json) => {
      let session = this.sessions.get(id);
      if (!session && this.opening) {
        // Events while the session's open call is still suspended.
        session = this.opening;
        this.register(session, id);
      }
      session?.dispatch(JSON.parse(json) as KakouneSessionEvent);
    };
  }

  /** Load the WebAssembly module and start a headless Kakoune server. */
  static async load(options: EngineOptions = {}): Promise<KakouneEngine> {
    const { shell, ...loadOptions } = options;
    const mod = await loadKakouneModule({ ...loadOptions, shell: !!shell });
    const engine = new KakouneEngine(mod, !!shell);
    if (shell) mod.kakShell = (request) => engine.runShell(shell, request);
    const configDir = `${mod.ENV.HOME ?? "/home/web_user"}/.config/kak`;
    mod.FS.mkdirTree(configDir);
    openHostDevice(mod.FS, (message) => {
      engine.hostMessages.push(message);
      engine.scheduleTick();
    });
    if (options.userKakrc !== undefined) mod.FS.writeFile(`${configDir}/kakrc`, options.userKakrc);
    const args = ["-ui", "json", "-d", "-s", "browser"];
    if (!options.kakrc) args.push("-n");
    // Inline completion menus would be drawn by the host; keep them to prompts by default.
    args.push("-E", ["set-option global autocomplete prompt", HOST_SCRIPT, options.config ?? ""].join("\n"));
    // A Promise on the shell build when the kakrc ran a shell command.
    const status = await (mod.callMain(args) as MaybePromise<number>);
    if (status !== 0) throw new Error(`Kakoune failed to start (status ${status})`);
    return engine;
  }

  /** Open a new session (Kakoune client + buffer). */
  open(options: SessionOptions): KakouneSession {
    const session = new KakouneSession(this, options);
    const setup = sessionScript({ commands: !!options.onCommand, undo: !!options.onUndo });
    // Kakoune's last line always ends with "\n"; the host document's does not
    // (a host doc "a\n" has two lines, "a" and ""), so one is always added.
    const text = options.text + "\n";
    const opened = this.run((m) => withCStrings(m, [options.name ?? "", text, setup], (name, content, script) => {
      this.opening = session;
      return then(m._kak_bridge_open(name, content, options.rows ?? 24, options.cols ?? 80) as MaybePromise<number>, (id) =>
        id < 0 ? id : then(m._kak_bridge_exec(id, script) as MaybePromise<void>, () => id));
    }));
    const done = (id: number | undefined) => {
      this.opening = null;
      if (id === undefined) return; // disposed
      if (id < 0) throw new Error("Kakoune could not open a session");
      if (session.id < 0) this.register(session, id);
      this.scheduleTick();
    };
    if (opened instanceof Promise) void opened.then(done);
    else done(opened);
    return session;
  }

  /** Whether a shell command is running (shell build). */
  get shellBusy(): boolean {
    return this.shellCalls > 0;
  }

  /**
   * Called with true when a shell command starts and false when it is done.
   * While busy, Kakoune can't take edits: keys are queued, but a host editor
   * should not change its document (its positions would be stale).
   */
  onShellBusy(listener: (busy: boolean) => void): () => void {
    this.busyListeners.add(listener);
    return () => this.busyListeners.delete(listener);
  }

  /**
   * Close every session and stop running Kakoune's main loop. The engine
   * can't be used afterwards (the WebAssembly memory is freed once unreferenced).
   */
  dispose() {
    for (const session of [...this.sessions.values()]) session.close();
    const stop = () => {
      this.disposed = true;
      clearTimeout(this.timer);
    };
    if (this.tail) void this.tail.then(stop);
    else stop();
  }

  /** @internal */
  forget(id: number) {
    this.sessions.delete(id);
  }

  /**
   * @internal Run `fn` now, or after the pending calls if one is suspended
   * (shell build). Returns its result, or a Promise of it.
   */
  run<T>(fn: (mod: KakouneModule) => MaybePromise<T>): MaybePromise<T | undefined> {
    if (this.disposed) return undefined;
    const call = () => (this.disposed ? undefined : fn(this.module));
    if (!this.tail) {
      const result = call();
      if (result instanceof Promise) this.track(result);
      return result;
    }
    const result = this.tail.then(call);
    this.track(result);
    return result;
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

  private register(session: KakouneSession, id: number) {
    session.id = id;
    this.sessions.set(id, session);
  }

  private track(promise: Promise<unknown>) {
    const tail = promise.then(() => {}, (e: unknown) => console.error("[kakoune]", e));
    this.tail = tail;
    void tail.then(() => {
      if (this.tail === tail) this.tail = null;
    });
  }

  private async runShell(shell: KakouneShell, request: Parameters<KakouneShell>[0]) {
    if (this.shellCalls++ === 0) this.busyListeners.forEach((l) => l(true));
    try {
      return await shell(request);
    } finally {
      if (--this.shellCalls === 0) this.busyListeners.forEach((l) => l(false));
    }
  }

  private tick = () => {
    this.tickQueued = false;
    const after = (next: number | undefined) => {
      clearTimeout(this.timer);
      // Wake up for Kakoune's own timers (idle hooks, autoinfo delay, ...).
      if (next !== undefined && next >= 0 && !this.disposed) this.timer = setTimeout(this.tick, Math.max(next, 1));
      for (const message of this.hostMessages.splice(0)) this.sessions.get(clientId(message.client))?.handleHostMessage(message);
    };
    const next = this.run((m) => m._kak_tick() as MaybePromise<number>);
    if (next instanceof Promise) void next.then(after);
    else after(next);
  };
}

/** The session of a client; the C++ side names them `cm<id>`. */
function clientId(name: string): number {
  return Number(/^cm(\d+)$/.exec(name)?.[1] ?? -1);
}

export class KakouneSession {
  private closed = false;
  /** Kakoune's id for this session; -1 until its open call is done (shell build). */
  id = -1;

  /** @internal */
  constructor(private readonly engine: KakouneEngine, private readonly options: SessionOptions) {}

  /** @internal */
  dispatch(event: KakouneSessionEvent) {
    if (this.closed) return;
    if (event.exit !== undefined) this.close();
    this.options.onEvent(event);
  }

  /** @internal */
  handleHostMessage({ client, kind, args }: HostMessage) {
    const { onCommand, onUndo } = this.options;
    if (this.closed) return;
    if (kind === "display") {
      if (onCommand) void this.exec(homeCommand(client));
    } else if (kind === "command") {
      for (const command of hostCommands(args)) {
        if (onCommand?.(command) !== false) continue;
        void this.showError(`':${args[0]}' is not available in this editor`);
        break;
      }
    } else if ((kind === "undo" || kind === "redo") && onUndo) {
      const count = Math.max(1, Number(args[0]) || 0);
      for (let i = 0; i < count; i++) {
        if (onUndo(kind) !== false) continue;
        if (i === 0) void this.showError(`nothing left to ${kind}`);
        break;
      }
    }
  }

  private showError(message: string) {
    return this.exec(`echo -markup ${quoteKakoune(`{Error}${message}`)}`);
  }

  get isClosed() {
    return this.closed;
  }

  /** Resolves once Kakoune has handled the call (right away without a shell). */
  private call(fn: (mod: KakouneModule) => MaybePromise<unknown>): Promise<void> {
    if (this.closed) return Promise.resolve();
    const result = this.engine.run(fn);
    this.engine.scheduleTick();
    return Promise.resolve(result).then(() => {});
  }

  /** Send keys in Kakoune notation: "x", "<a-s>", "<c-r>", "<lt>", "<ret>"... */
  keys(...keys: string[]): Promise<void> {
    return this.call((m) => withCStrings(m, [keys.join("")], (p) => m._kak_bridge_keys(this.id, p)));
  }

  /** Paste text the way a terminal would (bracketed paste). */
  paste(text: string): Promise<void> {
    return this.call((m) => withCStrings(m, [text], (p) => m._kak_bridge_paste(this.id, p)));
  }

  resize(rows: number, cols: number): Promise<void> {
    return this.call((m) => m._kak_bridge_resize(this.id, rows, cols));
  }

  /** Apply an edit the host already made to its own document (end exclusive). */
  replace(fromLine: number, fromCol: number, toLine: number, toCol: number, text: string): Promise<void> {
    return this.call((m) => withCStrings(m, [text], (p) => m._kak_bridge_replace(this.id, fromLine, fromCol, toLine, toCol, p)));
  }

  /** Replace Kakoune's selections (inclusive ranges). */
  select(ranges: KakouneRange[], main = 0): Promise<void> {
    if (ranges.length === 0) return Promise.resolve();
    return this.call((m) => {
      const ptr = m._malloc(ranges.length * 16);
      m.HEAP32.set(ranges.flat(), ptr >> 2);
      const result = m._kak_bridge_select(this.id, ptr, ranges.length, main) as MaybePromise<void>;
      if (result instanceof Promise) return result.finally(() => m._free(ptr));
      m._free(ptr);
      return result;
    });
  }

  /** Execute Kakoune commands in this session's context. Resolves once they ran. */
  exec(command: string): Promise<void> {
    return this.call((m) => withCStrings(m, [command], (p) => m._kak_bridge_exec(this.id, p)));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    void this.engine.run((m) => {
      const result = m._kak_bridge_close(this.id) as MaybePromise<void>;
      this.engine.forget(this.id);
      return result;
    });
  }
}
