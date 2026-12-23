// Messages from Kakoune commands to the host: a hidden `kakoune-host` command
// writes to a device file of the in-memory filesystem. Everything here is
// Kakoune script and JavaScript, so it needs nothing from the C++ side.
//
// Mappings of a session are in its buffer's scope. A normal mode mapping is the
// right place for undo: Kakoune does not apply it to the character of `f` or
// `"`, in prompts or in insert mode.
//
// Commands are replaced themselves (`COMMANDS_SCRIPT`), so that it does not
// matter how they are reached: a user's own alias, a script, another buffer.
// Only names with a `!` can't be redefined; those are aliased in the buffer. An
// alias of the user to one of them still gets the original, so the engine also
// notices when a session's client quits or its buffer is deleted.

import type { EmscriptenFS } from "./module.js";

const DEVICE = "/dev/kakoune-host";

/** A command that would write, leave or replace the buffer of a session. */
export interface KakouneHostCommand {
  /** `:wq` and `:waq` arrive as a "write", and a "quit" unless the write was refused. */
  name: "write" | "quit" | "edit" | "buffer" | "buffer-next" | "buffer-previous" | "delete-buffer" | "rename-buffer";
  /** Whether it was forced (`:q!`, `:w -force`). */
  force: boolean;
  /** The arguments as typed, switches included. */
  args: string[];
}

const COMMANDS: Record<string, KakouneHostCommand["name"][]> = {};
for (const [names, ...commands] of [
  ["write w write! w! write-all wa", "write"],
  ["write-quit wq write-quit! wq! write-all-quit waq", "write", "quit"],
  // `kill` would end the server, and with it every editor on the page.
  ["quit q quit! q! kill kill!", "quit"],
  ["edit e edit! e!", "edit"],
  ["buffer b", "buffer"],
  ["buffer-next bn", "buffer-next"],
  ["buffer-previous bp", "buffer-previous"],
  ["delete-buffer db delete-buffer! db!", "delete-buffer"],
  ["rename-buffer", "rename-buffer"],
] as [string, ...KakouneHostCommand["name"][]][])
  for (const name of names.split(" ")) COMMANDS[name] = commands;

/** Quote a string for a Kakoune command line. */
export function quoteKakoune(text: string): string {
  return `'${text.replace(/'/g, "''")}'`;
}

/** The hidden command an alias points to; unlike an alias, its name can't have a `!`. */
const hidden = (name: string) => `kakoune-host-${name.replace("!", "-force")}`;

/** Defines the host commands; run once, before the user's configuration. */
export const HOST_SCRIPT = [
  // The id of the session a buffer belongs to. There is no client in
  // `evaluate-commands -buffer`, or when a buffer is deleted.
  "declare-option -hidden str kakoune_host_session",
  `define-command -hidden -params 1.. kakoune-host %{ echo -to-file ${DEVICE} -quoting kakoune -- %val{client} %opt{kakoune_host_session} %arg{@} }`,
  // A hook can't change the buffer itself, so the session does (`showBuffer`).
  "hook -always global WinDisplay .* %{ kakoune-host display %val{hook_param} }",
  "hook -always global ClientRenamed (.*):(.*) %{ kakoune-host renamed %val{hook_param_capture_1} %val{hook_param_capture_2} }",
  // Shows a buffer that exists, like `buffer`, but can't be redefined. (An alias
  // is only followed once, so those of `sessionScript` don't apply to it.)
  "alias global kakoune-host-show-buffer edit!",
  "alias global kakoune-host-quit quit!",
  ...Object.keys(COMMANDS).map((name) => `define-command -hidden -params 0.. ${hidden(name)} %{ kakoune-host command ${name} %arg{@} }`),
].join("\n");

/**
 * Keys that a terminal sends as others, or that do nothing by themselves in
 * insert mode or a prompt. On one line, to go before a kakrc, which can map them.
 */
export const KEYS_SCRIPT = [
  "map global insert <s-ret> <ret>",
  "map global prompt <s-ret> <ret>",
  "map global insert <c-h> <backspace>",
].join("; ");

/**
 * Hands the commands to the host in the whole engine; run once, for the first
 * session with `onCommand`. Kakoune can't restore them.
 */
export const COMMANDS_SCRIPT = [
  ...Object.keys(COMMANDS)
    .filter((name) => /^[a-z-]{4,}$/.test(name)) // neither the short names, which are aliases, nor those with a `!`
    .map((name) => `define-command -override -params 0.. ${name} -docstring '${name}: handled by the editor' %{ kakoune-host command ${name} %arg{@} }`),
  `alias global kill! ${hidden("kill!")}`,
].join("\n");

/** Shows a buffer in a client. */
export const showBuffer = (name: string) => `kakoune-host-show-buffer -- ${quoteKakoune(name)}`;

/** Hands the undo keys to the host, or back to Kakoune. */
export const undoScript = (toHost: boolean) =>
  [["u", "undo"], ["U", "redo"], ["<c-k>", "undo"], ["<c-j>", "redo"]].map(([key, name]) => toHost
    ? `map buffer normal ${key} ': kakoune-host ${name} %val{count}<ret>' -docstring '${name}'`
    : `unmap buffer normal ${key}`).join("\n");

/** What a new session runs in its client. */
export function sessionScript(options: { commands: boolean; undo: boolean }): string {
  return [
    "set-option buffer kakoune_host_session %val{client_pid}", // its id, see kak_bridge_open()
    "hook -always buffer BufClose .* %{ kakoune-host closed }",
    "kakoune-host opened %val{bufname}",
    ...(options.commands ? Object.keys(COMMANDS).map((name) => `alias buffer ${name} ${hidden(name)}`) : []),
    ...(options.undo ? [undoScript(true)] : []),
  ].join("\n");
}

export interface HostMessage {
  /** The name of the Kakoune client that sent it; empty if none did. */
  client: string;
  /** The id of the session whose buffer it was sent from; NaN if none. */
  session: number;
  kind: string;
  args: string[];
}

/** The commands a `command` message stands for. */
export function hostCommands([typed, ...args]: string[]): KakouneHostCommand[] {
  const force = typed.endsWith("!") || args.includes("-force");
  return COMMANDS[typed].map((name) => ({ name, force, args }));
}

/** Creates the device; `listener` gets each message while the command that sent it still runs. */
export function openHostDevice(fs: EmscriptenFS, listener: (message: HostMessage) => void) {
  const device = fs.makedev(99, 0);
  const decoder = new TextDecoder();
  let text = "";
  fs.registerDevice(device, {
    open() {
      text = "";
    },
    write(_stream, buffer, offset, length) {
      text += decoder.decode(buffer.subarray(offset, offset + length), { stream: true });
      return length;
    },
    close() {
      const words = Array.from(text.matchAll(/'((?:[^']|'')*)'/g), (m) => m[1].replace(/''/g, "'"));
      const [client, session, kind, ...args] = words;
      if (kind) listener({ client, session: parseInt(session, 10), kind, args });
    },
  });
  fs.mkdev(DEVICE, 0o666, device);
}
