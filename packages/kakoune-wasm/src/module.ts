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
  readFile(path: string): Uint8Array;
  unlink(path: string): void;
  readdir(path: string): string[];
  analyzePath(path: string): { exists: boolean };
  chdir(path: string): void;
  makedev(major: number, minor: number): number;
  mkdev(path: string, mode: number, device: number): void;
  registerDevice(device: number, operations: {
    open(stream: unknown): void;
    write(stream: unknown, buffer: Uint8Array, offset: number, length: number): number;
    close(stream: unknown): void;
  }): void;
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
  /** Set by the host, shell build only: runs %sh{}, |, ! and $. */
  kakShell?: (request: ShellRequest) => Promise<ShellResult>;
}

/** A shell command from Kakoune: run it like `sh -c cmd sh ...params`. */
export interface ShellRequest {
  cmd: string;
  /** Positional parameters ($1...). */
  params: string[];
  /** The $kak_* variables the command uses, as "name=value". */
  env: string[];
  /** Standard input (e.g. the selections for `|`). */
  input: string;
}

export interface ShellResult {
  stdout: string;
  stderr: string;
  /** Exit status; -1 if killed. */
  status: number;
}

/** Runs Kakoune's shell commands, e.g. in a Linux VM such as unkernel. */
export type KakouneShell = (request: ShellRequest) => Promise<ShellResult>;

/** The Emscripten factory of a Kakoune build. */
export type KakouneFactory = (moduleArg: object) => Promise<unknown>;

/**
 * Loads the shell build of Kakoune: `() => import("kakoune-wasm/shell")`.
 * A function, so that bundlers keep the build in a chunk of its own that is
 * only fetched when a shell is used.
 */
export type ShellBuildLoader = () => Promise<{ default: KakouneFactory }>;

const SHELL_BUILD_MISSING =
  'kakoune-wasm: a shell needs the shell build, which is its own entry point. Pass `shellBuild: () => import("kakoune-wasm/shell")` along with `shell`.';

/** Whether this runtime can run the shell build (JSPI). */
export function shellSupported(): boolean {
  return typeof (WebAssembly as { Suspending?: unknown }).Suspending === "function";
}

type ExecResult = { stdout: string | Uint8Array; stderr: string | Uint8Array; exitCode: number | null };

/**
 * A {@link KakouneShell} from a child_process-like `exec(file, args, { env, input })`,
 * e.g. unkernel's `vm.exec`: runs `sh -c cmd sh params...` with the $kak_* variables.
 */
export function shellFromExec(
  exec: (file: string, args: string[], options: { env: Record<string, string>; input: string }) => Promise<ExecResult>,
): KakouneShell {
  const text = (s: string | Uint8Array) => (typeof s === "string" ? s : new TextDecoder().decode(s));
  return async ({ cmd, params, env, input }) => {
    const vars: Record<string, string> = {};
    for (const kv of env) {
      const eq = kv.indexOf("=");
      vars[kv.slice(0, eq)] = kv.slice(eq + 1);
    }
    const r = await exec("sh", ["-c", cmd, "sh", ...params], { env: vars, input });
    return { stdout: text(r.stdout), stderr: text(r.stderr), status: r.exitCode ?? -1 };
  };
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
   * Load the shell build: %sh{}, |, ! and $ call `Module.kakShell`, and every
   * export may suspend (JSPI) and return a Promise. Needs
   * `WebAssembly.Suspending` ({@link shellSupported}) and `shellBuild`.
   */
  shell?: boolean;
  /** Where the shell build comes from: `() => import("kakoune-wasm/shell")`. Needed with `shell`. */
  shellBuild?: ShellBuildLoader;
}

/** Instantiate the Kakoune WebAssembly module. `main` has not run yet. */
export async function loadKakouneModule(options: LoadOptions = {}): Promise<KakouneModule> {
  // The shell build is not imported here, so that bundlers leave it out of apps
  // that never use a shell; the host hands over a loader for it.
  let factory: KakouneFactory = createKakoune;
  if (options.shell) {
    if (!options.shellBuild) throw new Error(SHELL_BUILD_MISSING);
    factory = (await options.shellBuild()).default;
  }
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
