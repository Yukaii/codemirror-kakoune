// Messages from Kakoune commands to the host: a hidden `kakoune-host` command
// writes to a device file of the in-memory filesystem. Everything here is
// Kakoune script and JavaScript, so it needs nothing from the C++ side.
//
// Mappings and aliases of a session are in its buffer's scope. A normal mode
// mapping is the right place for undo: Kakoune does not apply it to the
// character of `f` or `"`, in prompts or in insert mode.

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
  `define-command -hidden -params 1.. kakoune-host %{ echo -to-file ${DEVICE} -quoting kakoune -- %val{client} %arg{@} }`,
  // A hook can't change the buffer itself, so the session does (`homeCommand`).
  "hook -always global WinDisplay .* %{ kakoune-host display }",
  // An alias always stands for the built-in command: this one works in buffers
  // where `buffer` is an alias too.
  "alias global kakoune-host-show-buffer buffer",
  ...Object.keys(COMMANDS).map((name) => `define-command -hidden -params 0.. ${hidden(name)} %{ kakoune-host command ${name} %arg{@} }`),
].join("\n");

/** Shows a session's own buffer in its client. */
export const homeCommand = (client: string) => `kakoune-host-home-${client}`;

/** What a new session runs in its client. */
export function sessionScript(options: { commands: boolean; undo: boolean }): string {
  return [
    ...(options.commands
      ? [
          `define-command -hidden -override "${homeCommand("%val{client}")}" "kakoune-host-show-buffer %%§%val{bufname}§"`,
          ...Object.keys(COMMANDS).map((name) => `alias buffer ${name} ${hidden(name)}`),
        ]
      : []),
    ...(options.undo
      ? [["u", "undo"], ["U", "redo"], ["<c-k>", "undo"], ["<c-j>", "redo"]].map(
          ([key, name]) => `map buffer normal ${key} ': kakoune-host ${name} %val{count}<ret>' -docstring '${name}'`)
      : []),
  ].join("\n");
}

export interface HostMessage {
  /** The Kakoune client that sent it. */
  client: string;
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
      const [client, kind, ...args] = words;
      if (kind) listener({ client, kind, args });
    },
  });
  fs.mkdev(DEVICE, 0o666, device);
}
