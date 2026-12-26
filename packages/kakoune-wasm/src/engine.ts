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

import { CharacterTable } from "./characters.js";
import {
  COMMANDS_SCRIPT,
  HOST_SCRIPT,
  KEYS_SCRIPT,
  hostCommands,
  openHostDevice,
  quoteKakoune,
  sessionScript,
  showBuffer,
  undoScript,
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
  /**
   * True with changes, selections or a mode that keys, pasted text or a command
   * led to, as opposed to an edit or selections from the host. A host should
   * scroll to the cursor only then: someone may be reading elsewhere while
   * another person edits.
   */
  input?: boolean;
  ui?: KakouneUIMessage;
  /** The client quit (e.g. `:q`) or its buffer was deleted; the session is dead. */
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
   * `:q`, `:e`, `:b`...), which then do nothing in Kakoune. Return true for one
   * that the host has done. For anything else Kakoune shows an error, and does
   * not run the rest of the command line, so that a command the host does not
   * know is never ignored in silence. It may return a promise, e.g. of a save;
   * the commands after it then wait. The session also stays on its buffer when
   * something else (`ga`, a script) displays another.
   *
   * It does not matter how the commands are reached, e.g. through an alias in a
   * kakrc, except for an alias to a name with a `!`: Kakoune still runs those
   * itself. If that quits or deletes the buffer, this is called (with `force`)
   * and the session ends.
   *
   * Without it these commands are Kakoune's own: `:q` ends the session, and
   * `:e` leaves it on a buffer the host does not see. That is only so while no
   * session of the engine has it, though: after that, they are errors in a
   * session without it (and `:q` still ends the session).
   */
  onCommand?: (command: KakouneHostCommand) => boolean | PromiseLike<boolean>;
  /**
   * The host owns undo: normal mode `u`, `U`, `<c-k>` and `<c-j>` call this
   * instead of using Kakoune's undo tree. Return false when there was nothing
   * to undo or redo. A kakrc can map other keys to
   * `: kakoune-host undo<ret>` and `: kakoune-host redo<ret>`. A kakrc's own
   * mappings of these four keys have no effect. See also
   * {@link KakouneSession.setOnUndo}.
   */
  onUndo?: (kind: "undo" | "redo") => boolean | void;
  /**
   * The session ended because of an error: it could not be opened, or Kakoune
   * failed, which ends all sessions of the engine and leaves it unusable. The
   * session is closed by then; nothing else follows. It is always called later,
   * not while a method of the engine or the session runs.
   *
   * Without it, the error is logged; `open` throws one that it knows at once.
   */
  onError?: (error: unknown) => void;
}

type MaybePromise<T> = T | Promise<T>;

/** `fn(value)`, once `value` is there. */
function then<T, U>(value: MaybePromise<T>, fn: (value: T) => MaybePromise<U>): MaybePromise<U> {
  return value instanceof Promise ? value.then(fn) : fn(value);
}

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  typeof (value as PromiseLike<unknown> | null | undefined)?.then === "function";

/**
 * Whether an error of a call into the module is the end of it: a trap, a stack
 * overflow or `exit()`. After those, its memory is in no known state. An error
 * that Kakoune throws arrives as a `WebAssembly.Exception`.
 */
const isFatal = (e: unknown) =>
  e instanceof WebAssembly.RuntimeError || e instanceof RangeError ||
  ["ExitStatus", "InternalError"].includes((e as Error | null | undefined)?.name ?? "");

const report = (e: unknown) => console.error("[kakoune]", e);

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
    if (!isFatal(e)) free();
    throw e;
  }
  if (result instanceof Promise) {
    return result.then((value) => {
      free();
      return value;
    }, (e: unknown) => {
      if (!isFatal(e)) free();
      throw e;
    });
  }
  free();
  return result;
}

export class KakouneEngine {
  private readonly sessions = new Map<number, KakouneSession>();
  private tickQueued = false;
  private disposed = false;
  /** What ended the engine. */
  private failure: { error: unknown } | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The last queued call, while calls are pending (shell build only). */
  private tail: Promise<unknown> | null = null;
  /** A session whose open call is running (its id isn't known yet). */
  private opening: KakouneSession | null = null;
  private shellCalls = 0;
  /** Sessions by the name of their client, which `:rename-client` can change. */
  private readonly clients = new Map<string, KakouneSession>();
  /**
   * Events for the host, and then messages. They wait until Kakoune's main loop
   * is done: a host that opens or closes a session, which it may well do in
   * response, would change the list of sessions that Kakoune is going through.
   */
  private events: Array<[KakouneSession, KakouneSessionEvent]> = [];
  private hostMessages: Array<[KakouneSession, HostMessage]> = [];
  private ticks = 0;
  /**
   * Pasted text and commands, and the keys after them. Kakoune applies these at
   * once, unlike keys, but the keys before them come first, and the host has to
   * know of their changes before it makes others.
   */
  private readonly inputs: Array<{ run: (mod: KakouneModule) => MaybePromise<unknown>; cancel: () => void }> = [];
  /** @internal For the characters that Kakoune can't hold. */
  readonly characters = new CharacterTable();
  /** `COMMANDS_SCRIPT` was run. */
  private commandsReplaced = false;
  private readonly busyListeners = new Set<(busy: boolean) => void>();

  private constructor(readonly module: KakouneModule, readonly hasShell: boolean) {
    module.onKakouneBridgeEvent = (id, json) => {
      let session = this.sessions.get(id);
      if (!session && this.opening) {
        // Events while the session's open call is still suspended.
        session = this.opening;
        this.register(session, id);
      }
      if (session) this.events.push([session, this.parseEvent(json)]);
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
    openHostDevice(mod.FS, (message) => engine.receive(message));
    // Before the user's own mappings, on their first line to keep the line numbers.
    if (options.userKakrc !== undefined) mod.FS.writeFile(`${configDir}/kakrc`, `${KEYS_SCRIPT}; ${options.userKakrc}`);
    const args = ["-ui", "json", "-d", "-s", "browser"];
    if (!options.kakrc) args.push("-n");
    // Inline completion menus would be drawn by the host; keep them to prompts by default.
    args.push("-E", ["set-option global autocomplete prompt", HOST_SCRIPT, options.kakrc && options.userKakrc !== undefined ? "" : KEYS_SCRIPT, options.config ?? ""].join("\n"));
    // A Promise on the shell build when the kakrc ran a shell command.
    const status = await (mod.callMain(args) as MaybePromise<number>);
    if (status !== 0) throw new Error(`Kakoune failed to start (status ${status})`);
    return engine;
  }

  /** Open a new session (Kakoune client + buffer). */
  open(options: SessionOptions): KakouneSession {
    const session = new KakouneSession(this, options);
    const failed = (error: unknown) => {
      if (!options.onError) throw error;
      session.failed(error);
    };
    if (this.disposed) {
      failed(this.failure ? new Error("Kakoune has failed", { cause: this.failure.error }) : new Error("The Kakoune engine was disposed"));
      return session;
    }
    let setup = sessionScript({ commands: !!options.onCommand, undo: !!options.onUndo });
    if (options.onCommand && !this.commandsReplaced) {
      this.commandsReplaced = true;
      setup = `${COMMANDS_SCRIPT}\n${setup}`;
    }
    // Kakoune's last line always ends with "\n"; the host document's does not
    // (a host doc "a\n" has two lines, "a" and ""), so one is always added.
    const text = this.characters.encode(options.text) + "\n";
    const opened = this.run((m) => withCStrings(m, [options.name ?? "", text, setup], (name, content, script) => {
      this.opening = session;
      return then(m._kak_bridge_open(name, content, options.rows ?? 24, options.cols ?? 80) as MaybePromise<number>, (id) => {
        if (id < 0) return id;
        this.register(session, id);
        return then(m._kak_bridge_exec(id, script) as MaybePromise<void>, () => id);
      });
    }));
    const done = (id: number | undefined) => {
      this.opening = null;
      if (this.failure) throw this.failure.error;
      if (id === undefined) return; // disposed
      if (id < 0) throw new Error("Kakoune could not open a session");
      this.scheduleTick();
    };
    if (opened instanceof Promise) opened.then(done).catch((e: unknown) => session.failed(e));
    else {
      try {
        done(opened);
      } catch (e) {
        failed(e);
      }
    }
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
    if (this.tail) void this.tail.then(() => this.stop());
    else this.stop();
  }

  /** @internal */
  forget(session: KakouneSession) {
    this.sessions.delete(session.id);
    for (const [name, other] of this.clients) if (other === session) this.clients.delete(name);
  }

  /**
   * @internal Run `fn` now, or after the pending calls if one is suspended
   * (shell build). Returns its result, or a Promise of it.
   */
  run<T>(fn: (mod: KakouneModule) => MaybePromise<T>): MaybePromise<T | undefined> {
    if (this.disposed) return undefined;
    const failed = (e: unknown) => {
      if (!isFatal(e)) throw e;
      this.fail(e);
      return undefined;
    };
    const call = (): MaybePromise<T | undefined> => {
      if (this.disposed) return undefined;
      try {
        const result = fn(this.module);
        return result instanceof Promise ? result.catch(failed) : result;
      } catch (e) {
        return failed(e);
      }
    };
    if (!this.tail) {
      const result = call();
      if (result instanceof Promise) this.track(result);
      return result;
    }
    const result = this.tail.then(call);
    this.track(result);
    return result;
  }

  /** Kakoune can't go on. */
  private fail(error: unknown) {
    if (this.failure) return;
    this.failure = { error };
    this.stop();
    if (!this.sessions.size && !this.opening) report(error); // `open` reports it otherwise
    for (const session of [...this.sessions.values()]) {
      this.forget(session);
      session.failed(error);
    }
  }

  private stop() {
    this.disposed = true;
    for (const input of this.inputs.splice(0)) input.cancel();
    clearTimeout(this.timer);
  }

  /**
   * @internal Handle input after the one before it: at once if that is in
   * Kakoune's own queue, unless `queue` is set.
   */
  input(fn: (mod: KakouneModule) => MaybePromise<unknown>, queue: boolean): MaybePromise<unknown> {
    if (!queue && !this.inputs.length) return this.run(fn);
    if (this.disposed) return undefined;
    return new Promise((resolve, reject) => {
      // The error is the caller's, unless it ends the engine.
      const failed = (e: unknown) => {
        if (!isFatal(e)) return reject(e as Error);
        resolve(undefined);
        throw e;
      };
      const run = (m: KakouneModule) => {
        try {
          const done = fn(m);
          if (done instanceof Promise) return done.then(resolve, failed);
          resolve(done);
        } catch (e) {
          failed(e);
        }
      };
      this.inputs.push({ run, cancel: () => resolve(undefined) });
    });
  }

  /** @internal The events that `session` has yet to get. */
  pendingEvents(session: KakouneSession): KakouneSessionEvent[] {
    return this.events.filter(([to]) => to === session).map(([, event]) => event);
  }

  /** @internal Deliver them now. */
  flush(session: KakouneSession) {
    const events = this.pendingEvents(session);
    this.events = this.events.filter(([to]) => to !== session);
    for (const event of events) this.deliver(session, event);
  }

  /**
   * @internal Run Kakoune's main loop soon. Batched in a microtask so that events are
   * never delivered re-entrantly (e.g. inside a CodeMirror update).
   */
  scheduleTick() {
    if (this.tickQueued || this.disposed) return;
    this.tickQueued = true;
    queueMicrotask(this.tick);
  }

  private parseEvent(json: string): KakouneSessionEvent {
    // Rarely needed, and slower: the reviver sees every value.
    return JSON.parse(json, this.characters.decode(json) === json ? undefined
      : (_key, value: unknown) => (typeof value === "string" ? this.characters.decode(value) : value)) as KakouneSessionEvent;
  }

  private register(session: KakouneSession, id: number) {
    session.id = id;
    this.sessions.set(id, session);
  }

  /** A message from Kakoune; the command that sent it is still running. */
  private receive(message: HostMessage) {
    const { client, kind } = message;
    const args = (message.args = message.args.map((arg) => this.characters.decode(arg)));
    // Its own client may be showing another buffer; a message without a client
    // is about the buffer.
    const session = kind === "renamed" ? this.clients.get(args[0])
      : this.clients.get(client) ?? this.sessions.get(message.session);
    if (!session || session.isClosed) return;
    if (kind === "renamed") {
      this.clients.delete(args[0]);
      this.clients.set(args[1], session);
      return;
    }
    if (kind === "opened") {
      this.clients.set(client, session);
      session.bufferName = args[0];
      return;
    }
    // Before Kakoune frees the buffer: it would still report its changes.
    if (kind === "closed") session.closeNow(this.module);
    this.hostMessages.push([session, message]);
    this.scheduleTick();
  }

  private deliverEvents = () => {
    for (let next; (next = this.events.shift()); ) this.deliver(...next);
  };

  private deliver(session: KakouneSession, event: KakouneSessionEvent) {
    try {
      session.dispatch(event);
    } catch (e) {
      report(e);
    }
  }

  private track(promise: Promise<unknown>) {
    // It is done before anyone else hears of it: what they do then runs at once,
    // rather than after the calls that follow.
    const done = () => {
      if (this.tail === tail) this.tail = null;
    };
    const tail: Promise<void> = promise.then(done, (e) => {
      done();
      report(e);
    });
    this.tail = tail;
  }

  private async runShell(shell: KakouneShell, request: Parameters<KakouneShell>[0]) {
    queueMicrotask(this.deliverEvents); // Kakoune is suspended by then
    if (this.shellCalls++ === 0) this.busyListeners.forEach((l) => l(true));
    try {
      const { stdout, ...result } = await shell({ ...request, input: this.characters.decode(request.input) });
      return { stdout: this.characters.encode(stdout), ...result };
    } finally {
      if (--this.shellCalls === 0) this.busyListeners.forEach((l) => l(false));
    }
  }

  private tick = () => {
    this.tickQueued = false;
    this.step();
  };

  /** Run Kakoune's main loop once, and again after each of `inputs`. */
  private step(input?: (mod: KakouneModule) => MaybePromise<unknown>) {
    const after = (next: number | undefined) => {
      clearTimeout(this.timer);
      // Wake up for Kakoune's own timers (idle hooks, autoinfo delay, ...).
      if (next !== undefined && next >= 0 && !this.disposed) this.timer = setTimeout(this.tick, Math.max(next, 1));
      this.deliverEvents();
      const tick = ++this.ticks;
      for (const [session, message] of this.hostMessages.splice(0)) {
        try {
          session.handleHostMessage(message, tick);
        } catch (e) {
          report(e); // of a callback
        }
      }
      const following = this.inputs.shift();
      if (following) this.step(following.run);
    };
    let next: MaybePromise<number | undefined>;
    try {
      next = this.run((m) => then(input?.(m), () => {
        for (const session of this.sessions.values()) session.startTick();
        return m._kak_tick() as MaybePromise<number>;
      }));
    } catch (e) {
      report(e);
    }
    if (next instanceof Promise) void next.then(after, () => after(undefined)); // the error is reported
    else after(next);
  }
}

export class KakouneSession {
  private closed = false;
  private readonly options: SessionOptions;
  /** Kakoune's id for this session; -1 until its open call is done (shell build). */
  id = -1;
  /** @internal The name Kakoune gave the buffer. */
  bufferName = "";
  /** The `onCommand` call that is not done yet, and those waiting for it. */
  private pendingCommands: Promise<void> | null = null;
  /** Kakoune got keys, pasted text or a command since the last tick began, and before that. */
  private acted = false;
  private wasActed = false;
  /** The tick of the last command that the host refused. */
  private refusedTick = 0;
  private endedBy: unknown;

  /** @internal */
  constructor(private readonly engine: KakouneEngine, options: SessionOptions) {
    this.options = { ...options };
  }

  /** @internal */
  dispatch(event: KakouneSessionEvent) {
    if (this.closed) return;
    if (event.exit !== undefined) {
      this.close();
      this.ended("quit");
    }
    if (this.wasActed && !event.ui && event.exit === undefined) event.input = true;
    this.options.onEvent(event);
  }

  /** @internal It could not be opened, or the engine failed. */
  failed(error: unknown) {
    if (this.closed) return;
    this.closed = true;
    this.endedBy = error;
    const { onError } = this.options;
    if (onError) queueMicrotask(() => onError(error));
    else report(error);
  }

  /** @internal */
  startTick() {
    this.wasActed = this.acted;
    this.acted = false;
  }

  /** Tells the host what ended the session, unless it was the host. */
  private ended(name: "quit" | "delete-buffer") {
    void this.ask({ name, force: true, args: [] });
  }

  /** @internal `tick` is the same for what one command line sent. */
  handleHostMessage({ kind, args }: HostMessage, tick: number) {
    const { onCommand, onUndo } = this.options;
    if (kind === "closed") {
      this.ended("delete-buffer");
      this.options.onEvent({ exit: 0 });
    }
    if (this.closed) return;
    if (kind === "display") {
      if (onCommand && args[0] !== this.bufferName) void this.exec(showBuffer(this.bufferName), { immediate: true });
    } else if (kind === "command") {
      const run = () => this.runCommand(args, hostCommands(args), tick);
      const done = this.pendingCommands ? this.pendingCommands.then(run) : run();
      if (!done) return;
      const pending: Promise<void> = done.then(() => {
        if (this.pendingCommands === pending) this.pendingCommands = null;
      });
      this.pendingCommands = pending;
    } else if ((kind === "undo" || kind === "redo") && onUndo) {
      const count = Math.max(1, Number(args[0]) || 0);
      for (let i = 0; i < count; i++) {
        if (onUndo(kind) !== false) continue;
        if (i === 0) void this.showError(`nothing left to ${kind}`);
        break;
      }
    }
  }

  /** What the host says to a command; an error counts as a refusal. */
  private ask(command: KakouneHostCommand): MaybePromise<boolean> {
    const failed = (e: unknown) => {
      report(e);
      return false;
    };
    try {
      const answer = this.options.onCommand?.(command);
      return isThenable(answer) ? Promise.resolve(answer).then((ok) => ok === true).catch(failed) : answer === true;
    } catch (e) {
      return failed(e);
    }
  }

  /** Hands `commands` to the host one after the other, as long as it takes them. */
  private runCommand(typed: string[], commands: KakouneHostCommand[], tick: number): void | Promise<void> {
    const [command, ...rest] = commands;
    // An error ends a command line: `:w; q` must not quit without having saved.
    if (!command || this.closed || this.refusedTick === tick) return;
    if (!this.options.onCommand && command.name === "quit") return void this.exec("kakoune-host-quit");
    return then(!!this.options.onCommand && this.ask(command), (taken): void | Promise<void> => {
      if (taken) return this.runCommand(typed, rest, tick);
      this.refusedTick = tick;
      void this.showError(`':${typed[0]}' is not available in this editor`);
    }) as void | Promise<void>;
  }

  private showError(message: string) {
    return this.exec(`echo -markup ${quoteKakoune(`{Error}${message}`)}`, { immediate: true });
  }

  get isClosed() {
    return this.closed;
  }

  /** The error that ended the session, which `onError` gets too. */
  get error(): unknown {
    return this.endedBy;
  }

  /** Resolves once Kakoune has handled the call (right away without a shell). */
  private call(fn: (mod: KakouneModule) => MaybePromise<unknown>, input?: "keys" | "paste" | "command"): Promise<void> {
    if (this.closed) return Promise.resolve();
    const act = (mod: KakouneModule) => {
      this.acted = true;
      return fn(mod);
    };
    const result = !input ? this.engine.run(fn) : this.engine.input(act, input !== "keys");
    this.engine.scheduleTick();
    return Promise.resolve(result).then(() => {});
  }

  /**
   * Events that Kakoune has sent and `onEvent` has yet to get, while other
   * sessions get theirs. Until then Kakoune's text is ahead of the host's by
   * their changes, so an edit that the host makes at that time (in response to
   * the event of another session) must be rebased over them before `replace`,
   * and they over the edit. Or `flush()` first, if the host can.
   *
   * With a shell, calls wait for one another: Kakoune may get to know of edits
   * later, and its changes are only here once it has made them. These events do
   * not say whether they are `input` yet.
   *
   * @experimental The `kakouneWasm()` of the CodeMirror packages needs it; it
   * may still change in a minor release.
   */
  get pendingEvents(): readonly KakouneSessionEvent[] {
    return this.engine.pendingEvents(this);
  }

  /**
   * Get `pendingEvents` now.
   *
   * @experimental See `pendingEvents`.
   */
  flush() {
    this.engine.flush(this);
  }

  /** Send keys in Kakoune notation: "x", "<a-s>", "<c-r>", "<lt>", "<ret>"... */
  keys(...keys: string[]): Promise<void> {
    return this.call((m) => withCStrings(m, [this.encode(keys.join(""))], (p) => m._kak_bridge_keys(this.id, p)), "keys");
  }

  /** Paste text the way a terminal would (bracketed paste). */
  paste(text: string): Promise<void> {
    return this.call((m) => {
      // Unlike for keys, Kakoune does not handle the one error there can be, in
      // insert mode in a buffer that has become read-only.
      const failed = (e: unknown) => {
        if (isFatal(e)) throw e;
        void this.showError("buffer is read-only");
      };
      try {
        const done: unknown = withCStrings(m, [this.encode(text)], (p) => m._kak_bridge_paste(this.id, p));
        return done instanceof Promise ? done.catch(failed) : done;
      } catch (e) {
        failed(e);
      }
    }, "paste");
  }

  resize(rows: number, cols: number): Promise<void> {
    return this.call((m) => m._kak_bridge_resize(this.id, rows, cols));
  }

  /**
   * Apply an edit the host already made to its own document (end exclusive).
   * See `pendingEvents` for one made while another session gets its events.
   */
  replace(fromLine: number, fromCol: number, toLine: number, toCol: number, text: string): Promise<void> {
    return this.call((m) => withCStrings(m, [this.encode(text)], (p) => m._kak_bridge_replace(this.id, fromLine, fromCol, toLine, toCol, p)));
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

  /**
   * Execute Kakoune commands in this session's context, after the keys sent
   * before them. Resolves once they ran.
   *
   * With `immediate`, they run before keys that wait and do not count as `input`
   * of the events. That is for the host's own settings, such as
   * `set-option buffer ...`; it must not change the text.
   */
  exec(command: string, options: { immediate?: boolean } = {}): Promise<void> {
    return this.call((m) => this.run(m, command), options.immediate ? undefined : "command");
  }

  /** Set, replace or remove (with no argument) `onUndo`. */
  setOnUndo(onUndo?: SessionOptions["onUndo"]) {
    if (!onUndo !== !this.options.onUndo) void this.exec(undoScript(!!onUndo), { immediate: true });
    this.options.onUndo = onUndo;
  }

  private run(m: KakouneModule, command: string) {
    return withCStrings(m, [this.encode(command)], (p) => m._kak_bridge_exec(this.id, p) as MaybePromise<void>);
  }

  private encode(text: string) {
    return this.engine.characters.encode(text);
  }

  /**
   * The text of the buffer as Kakoune has it, without its final line break: to
   * check that it is still the host's. It is read after everything sent before
   * this call. If more was sent since, its events may come before this resolves,
   * and the text is older than they are. Rejects if the session is closed by then.
   */
  async text(): Promise<string> {
    const { FS } = this.engine.module;
    const file = `/tmp/kakoune-text-${this.id}`;
    // As one call, so that others don't use the file at the same time.
    const read = (m: KakouneModule) => {
      if (this.closed) return undefined;
      const written = this.run(m, `evaluate-commands -draft -no-hooks %{ execute-keys '%'; echo -quoting raw -to-file ${file} -- %val{selection} }`);
      return then(written, () => {
        // Not as "utf8", which drops a byte order mark.
        const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(FS.readFile(file));
        FS.unlink(file);
        return this.engine.characters.decode(text.slice(0, -1));
      });
    };
    const text = this.closed ? undefined : this.engine.input(read, true);
    this.engine.scheduleTick();
    const result = (await text) as string | undefined;
    if (result === undefined) throw new Error("The Kakoune session is closed");
    return result;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    void this.engine.run((m) => this.release(m));
  }

  /** @internal Close it from inside a command that Kakoune is running. */
  closeNow(module: KakouneModule) {
    this.closed = true;
    void this.release(module);
  }

  private release(module: KakouneModule) {
    const result = module._kak_bridge_close(this.id) as MaybePromise<void>;
    this.engine.forget(this);
    return result;
  }
}
