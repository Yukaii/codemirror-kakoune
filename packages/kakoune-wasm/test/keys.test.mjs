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
