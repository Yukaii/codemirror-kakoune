// Loads the Emscripten build of upstream Kakoune (src/wasm/kak.mjs + kak.wasm,
// produced by scripts/build-wasm.sh).
//
// Kakoune's main loop normally blocks in pselect(). The patched build returns
// from run_server() after start up and exposes one loop iteration as
// `_kak_tick()`, which the host calls after input and when a timer is due.

import createKakoune from "./wasm/kak.mjs";

export interface EmscriptenFS {
  mkdirTree(path: string): void;
  mount(type: unknown, opts: object, mountpoint: string): void;
  syncfs(populate: boolean, callback: (err: unknown) => void): void;
  writeFile(path: string, data: string): void;
  readFile(path: string, opts: { encoding: "utf8" }): string;
  readdir(path: string): string[];
  analyzePath(path: string): { exists: boolean };
  chdir(path: string): void;
}

/** The raw Emscripten module. Prefer {@link KakouneEngine} for embedding. */
export interface KakouneModule {
  FS: EmscriptenFS;
  ENV: Record<string, string>;
  IDBFS?: unknown;
  HEAP32: Int32Array;
  callMain(args: string[]): number;
  ccall(name: string, ret: null, types: string[], args: unknown[]): void;
  stringToNewUTF8(str: string): number;
  _malloc(size: number): number;
  _free(ptr: number): void;
  _kak_tick(): number;
  _kak_exit_status(): number;
  _kak_bridge_open(name: number, content: number, rows: number, cols: number): number;
  _kak_bridge_close(id: number): void;
  _kak_bridge_keys(id: number, keys: number): void;
  _kak_bridge_paste(id: number, text: number): void;
  _kak_bridge_resize(id: number, rows: number, cols: number): void;
  _kak_bridge_replace(id: number, bl: number, bc: number, el: number, ec: number, text: number): void;
  _kak_bridge_select(id: number, ranges: number, count: number, main: number): void;
  _kak_bridge_exec(id: number, command: number): void;
  /** Set by the host: JSON-RPC messages from `kak -ui json`. */
  onKakouneMessage?: (message: string) => void;
  /** Set by the host: events for embedded sessions (see wasm_bridge.cc). */
  onKakouneBridgeEvent?: (session: number, event: string) => void;
}

export const RUNTIME_DIR = "/kak/share/kak";
export const HOME = "/home/web_user";

export interface LoadOptions {
  print?: (line: string) => void;
  printErr?: (line: string) => void;
  /** Extra environment variables, applied before Kakoune reads its environment. */
  env?: Record<string, string>;
  /** Called with the module before `main` can run (mount filesystems, etc.). */
  onModule?: (mod: KakouneModule) => void;
  /** Override where kak.wasm is fetched from. */
  locateFile?: (path: string, prefix: string) => string;
  /**
   * Another build's module factory, e.g. the experimental shell build
   * (`KAK_WASM_SHELL=1 scripts/build-wasm.sh`, src/wasm-shell/kak.mjs).
   */
  factory?: (moduleArg: object) => Promise<unknown>;
}

/** Instantiate the Kakoune WebAssembly module. `main` has not run yet. */
export async function loadKakouneModule(options: LoadOptions = {}): Promise<KakouneModule> {
  const factory = options.factory ?? createKakoune;
  return (await factory({
    print: options.print ?? ((s: string) => console.log("[kak]", s)),
    printErr: options.printErr ?? ((s: string) => console.warn("[kak]", s)),
    ...(options.locateFile ? { locateFile: options.locateFile } : {}),
    preRun: [(m: KakouneModule) => {
      // Must happen before the runtime snapshots environ.
      m.ENV.KAKOUNE_RUNTIME = RUNTIME_DIR;
      m.ENV.KAKOUNE_CONFIG_DIR = `${HOME}/.config/kak`;
      m.ENV.HOME = HOME;
      m.ENV.PWD = HOME;
      Object.assign(m.ENV, options.env);
      options.onModule?.(m);
    }],
  })) as KakouneModule;
}

/** Call `fn` with a malloc'ed UTF-8 copy of `str` (safe for large strings, unlike ccall). */
export function withCString<T>(mod: KakouneModule, str: string, fn: (ptr: number) => T): T {
  const ptr = mod.stringToNewUTF8(str);
  try {
    return fn(ptr);
  } finally {
    mod._free(ptr);
  }
}
