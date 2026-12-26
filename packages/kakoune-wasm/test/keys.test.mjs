import assert from "node:assert/strict";
import { after, test } from "node:test";
import { isTextKey, keyFromEvent } from "../dist/index.js";

const platform = Object.getOwnPropertyDescriptor(globalThis, "navigator");
const on = (name) => Object.defineProperty(globalThis, "navigator", { value: { platform: name }, configurable: true });
after(() => (platform ? Object.defineProperty(globalThis, "navigator", platform) : delete globalThis.navigator));

const press = (key, { graph = false, ...init } = {}) => ({
  key, code: "", ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, isComposing: false,
  getModifierState: (name) => name === "AltGraph" && graph,
  ...init,
});

test("a character typed with AltGr is text", () => {
  for (const name of ["Win32", "Linux x86_64"]) {
    on(name);
    // Windows reports Ctrl and Alt too.
    for (const held of [{}, { ctrlKey: true, altKey: true }]) {
      const at = press("@", { code: "KeyQ", graph: true, ...held });
      assert.equal(keyFromEvent(at), undefined);
      assert.equal(isTextKey(at), true);
    }
    const enter = press("Enter", { graph: true });
    assert.equal(keyFromEvent(enter), "<ret>");
    assert.equal(isTextKey(enter), false);
  }
});

test("Ctrl and Alt are Kakoune's, and so is Option on macOS", () => {
  on("Win32");
  assert.equal(keyFromEvent(press("q", { code: "KeyQ", ctrlKey: true, altKey: true })), "<c-a-q>");
  assert.equal(isTextKey(press("q", { ctrlKey: true })), false);
  assert.equal(isTextKey(press("q")), true);
  assert.equal(isTextKey(press("q", { metaKey: true })), false);
  on("MacIntel");
  const option = press("œ", { code: "KeyQ", altKey: true, graph: true });
  assert.equal(keyFromEvent(option), "<a-q>");
  assert.equal(isTextKey(option), false);
});

test("Alt with a dead key is a key only where no text is typed", () => {
  on("MacIntel");
  // Option+i on a US layout begins a character with a circumflex.
  const dead = (code, init) => press("Dead", { code, altKey: true, graph: true, keyCode: 229, ...init });
  const command = { text: false };
  assert.equal(keyFromEvent(dead("KeyI")), undefined);
  assert.equal(keyFromEvent(dead("KeyI"), { text: true }), undefined);
  assert.equal(keyFromEvent(dead("KeyI"), command), "<a-i>");
  assert.equal(keyFromEvent(dead("KeyN", { shiftKey: true }), command), "<a-N>");
  assert.equal(keyFromEvent(dead("Backquote"), command), "<a-`>");
  assert.equal(keyFromEvent(dead("KeyI", { altKey: false }), command), undefined);
  on("Win32");
  assert.equal(keyFromEvent(dead("KeyI", { ctrlKey: true }), command), undefined); // AltGr
});

test("a character typed with Option is one where text is typed", () => {
  on("MacIntel");
  const option = (key, code, init) => press(key, { code, altKey: true, graph: true, ...init });
  const text = { text: true };
  // A German layout: Option with 5, 6, 7, 8, 9, l and n.
  for (const [key, code] of [["[", "Digit5"], ["]", "Digit6"], ["|", "Digit7"], ["{", "Digit8"], ["}", "Digit9"], ["@", "KeyL"]])
    assert.equal(keyFromEvent(option(key, code), text), key);
  assert.equal(keyFromEvent(option("\\", "Digit7", { shiftKey: true }), text), "\\");
  assert.equal(keyFromEvent(option("<", "KeyZ"), text), "<lt>");
  // Letters and signs that no code needs stay Kakoune's, and so does the key's own character.
  assert.equal(keyFromEvent(option("ß", "KeyS"), text), "<a-s>");
  assert.equal(keyFromEvent(option("…", "Semicolon"), text), "<a-;>");
  assert.equal(keyFromEvent(option(";", "Semicolon"), text), "<a-;>");
  assert.equal(keyFromEvent(option("[", "Digit5", { ctrlKey: true }), text), "<c-a-5>");
  // Without text, a letter's key is a command, and a digit's is still only good for its character.
  assert.equal(keyFromEvent(option("@", "KeyL"), { text: false }), "<a-l>");
  assert.equal(keyFromEvent(option("|", "Digit7"), { text: false }), "|");
  assert.equal(keyFromEvent(option("|", "Digit7")), "<a-7>");
  on("Win32");
  assert.equal(keyFromEvent(press("|", { code: "Digit7", altKey: true }), text), "<a-7>");
});
