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

/** On macOS some browsers report Option as AltGraph, but there it is Kakoune's Alt. */
const holdsAltGraph = (e: KeyboardEvent) => e.getModifierState("AltGraph") && !/Mac|iP(hone|ad|od)/.test(navigator.platform);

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

/**
 * Translate a keydown into a Kakoune key, or undefined when the event should
 * be left to the text input path (plain printable characters, IME, ...).
 *
 * With `deadKeys`, Alt with a dead key is a key as well, such as Option+i, which
 * begins an accented character on macOS. Set it when Kakoune takes no text.
 */
export function keyFromEvent(e: KeyboardEvent, deadKeys = false): string | undefined {
  if (e.isComposing || e.key === "Process") return undefined;
  if (e.key === "Dead" && !(deadKeys && e.altKey && !holdsAltGraph(e))) return undefined;
  if (["Shift", "Control", "Alt", "Meta", "CapsLock"].includes(e.key)) return undefined;
  if (e.metaKey) return undefined; // leave Cmd shortcuts (copy/paste/...) to the browser

  const named = NAMED[e.key];
  if (named) {
    const mods = (e.ctrlKey ? "c-" : "") + (e.altKey ? "a-" : "") + (e.shiftKey ? "s-" : "");
    return `<${mods}${named}>`;
  }
  if ((!e.ctrlKey && !e.altKey) || isAltGraph(e)) return undefined; // printable: handled by the input event

  let ch = e.altKey ? (charFromCode(e) ?? e.key) : e.key;
  if (ch.length !== 1) return undefined;
  if (e.ctrlKey) ch = ch.toLowerCase(); // Kakoune has no <c-s-x> for letters
  const mods = (e.ctrlKey ? "c-" : "") + (e.altKey ? "a-" : "");
  return `<${mods}${CHAR_NAMES[ch] ?? ch}>`;
}
