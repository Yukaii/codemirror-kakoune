// Standalone host around the Emscripten build of upstream Kakoune (from the
// kakoune-wasm package), running Kakoune's own `-ui json` client.
//
// Kakoune runs its normal JSON UI (`kak -ui json`). The patched JsonUI hands
// every outgoing JSON-RPC message to `Module.onKakouneMessage`, and incoming
// requests are pushed with the exported `kak_send()`. Because the browser
// cannot block in pselect(), the patched run_server() returns after start up
// and its main loop body is exported as `kak_tick()`, which we call after
// each input and whenever Kakoune's next timer is due.

import { HOME, loadKakouneModule, type KakouneModule } from "kakoune-wasm";

export type RpcMessage = { jsonrpc: "2.0"; method: string; params: unknown[] };

export { HOME };

/** What the shell build hands the host for each %sh{}, |, ! and $. */
export interface ShellRequest { cmd: string; params: string[]; env: string[]; input: string }
export interface ShellResult { stdout: string; stderr: string; status: number }

export interface KakouneOptions {
  onMessage(message: RpcMessage): void;
  onExit(status: number): void;
  /** Files to write into $HOME on first run only (path relative to $HOME). */
  seedFiles?: Record<string, string>;
  /** Command line arguments after `-ui json`. */
  args?: string[];
  /**
   * Experimental: run shell commands on the host. Needs the JSPI shell build
   * (`factory`), whose exports may suspend and return Promises.
   */
  shell?: { factory: (moduleArg: object) => Promise<unknown>; run(request: ShellRequest): Promise<ShellResult> };
}

type AsyncExports = {
  _kak_send(json: number): number | Promise<number>;
  _kak_tick(): number | Promise<number>;
};

export class Kakoune {
  private tickTimer: ReturnType<typeof setTimeout> | undefined;
  private syncTimer: ReturnType<typeof setTimeout> | undefined;
  private exited = false;
  // Every call into wasm goes through this queue: with the shell build a call
  // can suspend (waiting for the shell), and Kakoune must not be re-entered.
  private queue: Promise<unknown> = Promise.resolve();
  private constructor(private readonly mod: KakouneModule & AsyncExports, private readonly opts: KakouneOptions) {}

  static async start(opts: KakouneOptions): Promise<Kakoune> {
    let kak: Kakoune | undefined;
    const mod = await loadKakouneModule(opts.shell ? { factory: opts.shell.factory } : {}) as KakouneModule & AsyncExports;
    if (opts.shell) Object.assign(mod, { kakShell: opts.shell.run });
    mod.onKakouneMessage = (text: string) => {
      // One call per message, but be lenient about batching.
      for (const line of text.split("\n")) if (line) kak?.opts.onMessage(JSON.parse(line) as RpcMessage);
    };
    kak = new Kakoune(mod, opts);
    await kak.mountHome();
    await kak.boot();
    return kak;
  }

  private enqueue<T>(fn: () => T | Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch((e) => console.error(e));
    return run;
  }

  /** Persist $HOME (your files and ~/.config/kak/kakrc) in IndexedDB. */
  private async mountHome() {
    const { FS } = this.mod;
    FS.mkdirTree(HOME);
    if (this.mod.IDBFS) {
      FS.mount(this.mod.IDBFS, {}, HOME);
      await new Promise<void>((resolve) => FS.syncfs(true, (err) => {
        if (err) console.warn("IDBFS load failed", err);
        resolve();
      }));
    }
    FS.mkdirTree(`${HOME}/.config/kak`);
    for (const [path, contents] of Object.entries(this.opts.seedFiles ?? {})) {
      const full = `${HOME}/${path}`;
      if (!FS.analyzePath(full).exists) {
        FS.mkdirTree(full.slice(0, full.lastIndexOf("/")));
        FS.writeFile(full, contents);
      }
    }
  }

  private async boot() {
    // cwd = $HOME so buffer names are short and :e/:w are relative to it.
    this.mod.FS.chdir(HOME);
    // A Promise when the kakrc ran a shell command (the shell build suspends).
    const status = await (this.mod.callMain(["-ui", "json", ...(this.opts.args ?? [])]) as number | Promise<number>);
    if (status !== 0) this.finish(status);
  }

  /** Read a file under $HOME, or "" if it doesn't exist. */
  readHomeFile(path: string): string {
    const full = `${HOME}/${path}`;
    return this.mod.FS.analyzePath(full).exists ? this.mod.FS.readFile(full, { encoding: "utf8" }) : "";
  }

  /** Write a file under $HOME and wait until it is saved to IndexedDB. */
  async writeHomeFile(path: string, contents: string): Promise<void> {
    this.mod.FS.writeFile(`${HOME}/${path}`, contents);
    if (!this.mod.IDBFS) return;
    await new Promise<void>((resolve, reject) => this.mod.FS.syncfs(false, (err) => (err ? reject(err) : resolve())));
  }

  send(method: string, ...params: unknown[]) {
    if (this.exited) return;
    const json = JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n";
    void this.enqueue(async () => {
      if (this.exited) return;
      const ptr = this.mod.stringToNewUTF8(json);
      try {
        await this.mod._kak_send(ptr);
      } finally {
        this.mod._free(ptr);
      }
    });
    this.tick();
  }

  private tick = () => {
    clearTimeout(this.tickTimer);
    void this.enqueue(async () => {
      if (this.exited) return;
      const next = await this.mod._kak_tick();
      if (next === -2) return this.finish(this.mod._kak_exit_status());
      // Wake up for Kakoune's own timers (idle hooks, autoinfo, ...).
      clearTimeout(this.tickTimer);
      if (next >= 0) this.tickTimer = setTimeout(this.tick, Math.max(next, 1));
      this.scheduleSync();
    });
  };

  private scheduleSync() {
    if (this.syncTimer || !this.mod.IDBFS) return;
    this.syncTimer = setTimeout(() => {
      this.syncTimer = undefined;
      this.mod.FS.syncfs(false, (err) => err && console.warn("IDBFS save failed", err));
    }, 1000);
  }

  private finish(status: number) {
    if (this.exited) return;
    this.exited = true;
    clearTimeout(this.tickTimer);
    this.mod.FS.syncfs(false, () => {});
    this.opts.onExit(status);
  }
}
