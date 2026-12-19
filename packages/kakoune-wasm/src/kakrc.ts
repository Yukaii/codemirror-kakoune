// Bring a desktop kakrc to the browser build.
//
// A real kakrc usually can't be sourced as is: there is no shell in
// WebAssembly (every %sh{} fails), and `source` stops at the first failing
// command, so one plug.kak line hides everything after it. `checkKakrc` runs
// each command on its own in a throwaway Kakoune and returns the file with the
// commands that can't work here commented out, plus a report of why.

import { KakouneEngine } from "./engine.js";
import { HOME, type KakouneShell, type ShellBuildLoader } from "./module.js";

/** Where the browser build reads the user kakrc from ($KAKOUNE_CONFIG_DIR/kakrc). */
export const USER_KAKRC_PATH = `${HOME}/.config/kak/kakrc`;

/** A run of whole lines holding one or more top-level commands. */
export interface KakrcUnit {
  /** 1-based, inclusive. */
  startLine: number;
  endLine: number;
  text: string;
}

export type KakrcUnitStatus = "ok" | "needs-shell" | "failed";

export interface KakrcUnitReport extends KakrcUnit {
  status: KakrcUnitStatus;
  /** Why it was commented out: Kakoune's error, or the reason it was skipped. */
  error?: string;
  /** Applied, but may not behave as on the desktop (e.g. keys the browser keeps). */
  warnings: string[];
}

export interface KakrcReport {
  units: KakrcUnitReport[];
  /** The input with every unit that isn't "ok" commented out: save this as the web kakrc. */
  kakrc: string;
  counts: Record<KakrcUnitStatus, number>;
}

// --- splitting ---------------------------------------------------------------
// Mirrors Kakoune's CommandParser (src/command_manager.cc) closely enough to
// find where each top-level command ends; it does not expand anything.

const BALANCED: Record<string, string> = { "{": "}", "(": ")", "[": "]", "<": ">" };
const isBlank = (c: string) => c === " " || c === "\t" || c === "\f";

interface Command { start: number; end: number }

/** Top-level commands as [start, end) offsets into `text`. */
function splitCommands(text: string): Command[] {
  const commands: Command[] = [];
  let i = 0;
  let start = -1;
  const n = text.length;

  // Unbalanced `'...'`-style quoting: a doubled delimiter is a literal one.
  const skipQuoted = (delim: string) => {
    while (i < n) {
      if (!text.startsWith(delim, i)) { i++; continue; }
      i += delim.length;
      if (!text.startsWith(delim, i)) return; // closing delimiter
      i += delim.length; // doubled: a literal delimiter
    }
  };
  const skipBalanced = (open: string, close: string) => {
    let level = 1;
    while (i < n && level > 0) {
      const c = text[i++];
      if (c === open) level++;
      else if (c === close) level--;
    }
  };
  const endCommand = (end: number) => {
    if (start >= 0) commands.push({ start, end });
    start = -1;
  };

  while (i < n) {
    const c = text[i];
    if (isBlank(c)) { i++; continue; }
    if (c === "\\" && text[i + 1] === "\n") { i += 2; continue; }
    if (c === "#") { while (i < n && text[i] !== "\n") i++; continue; }
    if (c === ";" || c === "\n") { endCommand(i); i++; continue; }

    if (start < 0) start = i;
    if (c === "\"" || c === "'") {
      i++;
      skipQuoted(c);
    } else if (c === "%") {
      i++;
      while (i < n && text[i] >= "a" && text[i] <= "z") i++;
      const cp = text.codePointAt(i);
      if (cp === undefined || /\p{L}/u.test(String.fromCodePoint(cp))) continue; // not a quoted token
      const delim = String.fromCodePoint(cp);
      i += delim.length;
      if (BALANCED[delim]) skipBalanced(delim, BALANCED[delim]);
      else skipQuoted(delim);
    } else {
      if (c === "\\" && (text[i + 1] === "%" || text[i + 1] === "'" || text[i + 1] === "\"")) i++;
      // Unquoted word: up to a blank or separator not escaped by a backslash.
      while (i < n) {
        const d = text[i];
        if ((isBlank(d) || d === ";" || d === "\n") && text[i - 1] !== "\\") break;
        i++;
      }
    }
  }
  endCommand(n);
  return commands;
}

/**
 * Split a kakrc into units of whole lines. Commands sharing a line (`a; b`)
 * share a unit, so commenting a unit out never touches another one.
 */
export function splitKakrc(text: string): KakrcUnit[] {
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") lineStarts.push(i + 1);
  const lineOf = (offset: number) => {
    let lo = 0, hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= offset) lo = mid; else hi = mid - 1;
    }
    return lo + 1;
  };
  const lines = text.split("\n");
  const units: KakrcUnit[] = [];
  for (const cmd of splitCommands(text)) {
    const startLine = lineOf(cmd.start);
    const endLine = lineOf(Math.max(cmd.start, cmd.end - 1));
    const last = units.at(-1);
    if (last && startLine <= last.endLine) {
      last.endLine = Math.max(last.endLine, endLine);
    } else {
      units.push({ startLine, endLine, text: "" });
    }
  }
  for (const u of units) u.text = lines.slice(u.startLine - 1, u.endLine).join("\n");
  return units;
}

// --- static checks -----------------------------------------------------------

const SHELL = /%sh[^a-z0-9\s]/i;

// Chords browsers handle themselves before a page sees them (Chrome, Firefox, Safari).
const BROWSER_KEYS = ["<c-w>", "<c-t>", "<c-n>", "<c-q>", "<c-tab>", "<c-s-tab>", "<c-W>", "<c-T>", "<c-N>"];

function warningsFor(text: string): string[] {
  const warnings: string[] = [];
  if (/^\s*map\b/m.test(text)) {
    const keys = BROWSER_KEYS.filter((k) => text.toLowerCase().includes(k.toLowerCase()));
    if (keys.length) warnings.push(`the browser keeps ${[...new Set(keys.map((k) => k.toLowerCase()))].join(", ")} for itself, so this mapping may never fire`);
  }
  return warnings;
}

// --- checking ------------------------------------------------------------------

const UNIT_FILE = "/tmp/kakrc-check-unit.kak";
const ERROR_FILE = "/tmp/kakrc-check-error";

export interface CheckKakrcOptions {
  /** Engine to check in. Defaults to a fresh one with the bundled kakrc, discarded afterwards. */
  engine?: KakouneEngine;
  /**
   * Check with this shell (the default engine then uses it): %sh{} commands
   * are run instead of being commented out.
   */
  shell?: KakouneShell;
  /** The shell build for the default engine: `() => import("kakoune-wasm/shell")`. Needed with `shell`. */
  shellBuild?: ShellBuildLoader;
}

/**
 * Run every command of `text` on its own and comment out the ones that can't
 * work in the browser. Commands are applied in the checking engine, so by
 * default a throwaway engine is used and the host's editors are untouched.
 */
export async function checkKakrc(text: string, options: CheckKakrcOptions = {}): Promise<KakrcReport> {
  const engine = options.engine ?? await KakouneEngine.load({
    kakrc: true,
    shell: options.shell,
    shellBuild: options.shellBuild,
    print: () => {},
    printErr: () => {},
  });
  const hasShell = engine.hasShell;
  const { FS } = engine.module;
  const session = engine.open({ text: "", name: "*kakrc-check*", onEvent: () => {} });
  const units: KakrcUnitReport[] = [];
  try {
    for (const unit of splitKakrc(text)) {
      if (!hasShell && SHELL.test(unit.text)) {
        units.push({ ...unit, status: "needs-shell", error: "uses %sh{}, and there is no shell in the browser", warnings: [] });
        continue;
      }
      FS.writeFile(UNIT_FILE, unit.text + "\n");
      FS.writeFile(ERROR_FILE, "");
      // `source` keeps the command's own quoting intact, unlike wrapping it in %{...}.
      await session.exec(`try %{ source ${UNIT_FILE} } catch %{ echo -to-file ${ERROR_FILE} -- %val{error} }`);
      const error = FS.readFile(ERROR_FILE, { encoding: "utf8" });
      if (error) {
        units.push({ ...unit, status: "failed", error: relocate(error, unit.startLine), warnings: [] });
      } else {
        units.push({ ...unit, status: "ok", warnings: warningsFor(unit.text) });
      }
    }
  } finally {
    session.close();
    if (!options.engine) engine.dispose();
  }

  const counts: Record<KakrcUnitStatus, number> = { "ok": 0, "needs-shell": 0, "failed": 0 };
  for (const u of units) counts[u.status]++;
  return { units, kakrc: commentOut(text, units), counts };
}

/**
 * "1:2: 'source': 2:5: 'plug': no such command" → "line 12:5: 'plug': no such command".
 * The first position is our `source` wrapper; the next one is within the unit.
 */
function relocate(error: string, startLine: number): string {
  return error.trim()
    .replace(/^\d+:\d+: 'source': /, "")
    .replace(/^(\d+):(\d+): /, (_, line: string, col: string) => `line ${startLine + Number(line) - 1}:${col}: `);
}

function commentOut(text: string, units: KakrcUnitReport[]): string {
  const lines = text.split("\n");
  for (const u of units) {
    if (u.status === "ok") continue;
    const reason = u.status === "needs-shell" ? "needs a shell" : `failed: ${(u.error ?? "").split("\n")[0]}`;
    for (let l = u.startLine - 1; l < u.endLine; l++) lines[l] = `# ${lines[l]}`;
    lines[u.startLine - 1] = `# [web: ${reason}]\n${lines[u.startLine - 1]}`;
  }
  return lines.join("\n");
}
