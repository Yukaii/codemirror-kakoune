// DOM KeyboardEvent -> Kakoune key notation (as accepted by `kak -ui json`
// "keys" requests, i.e. Kakoune's parse_keys()).

const NAMED: Record<string, string> = {
  Enter: "ret", Escape: "esc", Backspace: "backspace", Tab: "tab", Delete: "del",
  Insert: "ins", Home: "home", End: "end", PageUp: "pageup", PageDown: "pagedown",
  ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right",
};
for (let i = 1; i <= 12; i++) NAMED[`F${i}`] = `f${i}`;

// Characters that need a name inside <...> (or always, for "<").
const CHAR_NAMES: Record<string, string> = { " ": "space", "<": "lt", ">": "gt", "-": "minus", "+": "plus" };

// With Option/Alt held, macOS reports composed characters in `key` (Option+s
// is "ß"), so for <a-...> we recover the key from the physical position (US layout).
const CODE_CHARS: Record<string, [string, string]> = {
  Backquote: ["`", "~"], Minus: ["-", "_"], Equal: ["=", "+"], BracketLeft: ["[", "{"],
  BracketRight: ["]", "}"], Backslash: ["\\", "|"], Semicolon: [";", ":"], Quote: ["'", "\""],
  Comma: [",", "<"], Period: [".", ">"], Slash: ["/", "?"], Space: [" ", " "],
  Digit1: ["1", "!"], Digit2: ["2", "@"], Digit3: ["3", "#"], Digit4: ["4", "$"], Digit5: ["5", "%"],
  Digit6: ["6", "^"], Digit7: ["7", "&"], Digit8: ["8", "*"], Digit9: ["9", "("], Digit0: ["0", ")"],
};

function charFromCode(e: KeyboardEvent): string | undefined {
  const m = /^Key([A-Z])$/.exec(e.code);
  if (m) return e.shiftKey ? m[1] : m[1].toLowerCase();
  const pair = CODE_CHARS[e.code];
  return pair && pair[e.shiftKey ? 1 : 0];
}

const isMac = () => /Mac|iP(hone|ad|od)/.test(navigator.platform);

/** On macOS some browsers report Option as AltGraph, but there it is Kakoune's Alt. */
const holdsAltGraph = (e: KeyboardEvent) => e.getModifierState("AltGraph") && !isMac();

/**
 * Whether the key types a character with AltGr, such as "@" with AltGr+Q. On
 * Windows, Ctrl and Alt are reported as held then.
 */
const isAltGraph = (e: KeyboardEvent) => [...e.key].length === 1 && holdsAltGraph(e);

/** Whether the key is a character to type, not a shortcut. */
export function isTextKey(e: KeyboardEvent): boolean {
  return [...e.key].length === 1 && !e.metaKey && ((!e.ctrlKey && !e.altKey) || isAltGraph(e));
}

/** A single typed character, as a key string. */
export function charKey(ch: string): string {
  return ch === "<" ? "<lt>" : ch;
}

/** The characters that a key with Option types on a Mac, but for letters: `[`, `|` or `@` on many layouts. */
const OPTION_CHARS = /^[!-/:-@[-`{-~€]$/;

/**
 * A character typed with Option on a Mac, on a keyboard that has it only there.
 * A layout that gives a key the same character with Option as a US keyboard
 * without it leaves the key to Kakoune.
 */
const isOptionChar = (e: KeyboardEvent) =>
  isMac() && e.altKey && !e.ctrlKey && !e.metaKey && OPTION_CHARS.test(e.key) && e.key !== charFromCode(e);

/**
 * Translate a keydown into a Kakoune key, or undefined when the event should
 * be left to the text input path (plain printable characters, IME, ...).
 *
 * On a Mac, Option is both Kakoune's Alt and a way to type characters. With
 * `text: true`, for when Kakoune takes text, Option with a key that has `[`,
 * `|`, `@` and the like there is that character. With `text: false`, a dead key
 * such as Option+i, which would begin an accented letter, is a key with Alt.
 */
export function keyFromEvent(e: KeyboardEvent, { text }: { text?: boolean } = {}): string | undefined {
  if (e.isComposing || e.key === "Process") return undefined;
  if (e.key === "Dead" && !(text === false && e.altKey && !holdsAltGraph(e))) return undefined;
  if (["Shift", "Control", "Alt", "Meta", "CapsLock"].includes(e.key)) return undefined;
  if (e.metaKey) return undefined; // leave Cmd shortcuts (copy/paste/...) to the browser

  const named = NAMED[e.key];
  if (named) {
    const mods = (e.ctrlKey ? "c-" : "") + (e.altKey ? "a-" : "") + (e.shiftKey ? "s-" : "");
    return `<${mods}${named}>`;
  }
  if ((!e.ctrlKey && !e.altKey) || isAltGraph(e)) return undefined; // printable: handled by the input event

  // Kakoune has no commands on Alt with a digit.
  if (isOptionChar(e) && (text || (text === false && e.code.startsWith("Digit")))) return charKey(e.key);

  let ch = e.altKey ? (charFromCode(e) ?? e.key) : e.key;
  if (ch.length !== 1) return undefined;
  if (e.ctrlKey) ch = ch.toLowerCase(); // Kakoune has no <c-s-x> for letters
  const mods = (e.ctrlKey ? "c-" : "") + (e.altKey ? "a-" : "");
  return `<${mods}${CHAR_NAMES[ch] ?? ch}>`;
}
