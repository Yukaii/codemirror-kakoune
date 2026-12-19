// Tests of the face -> CSS conversion (run `pnpm build` first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { KAKOUNE_SURFACE_COLORS, faceStyle, resolveColor } from "../dist/index.js";

const face = (fg, bg, attributes = []) => ({ fg, bg, attributes });

test("resolveColor: named, hex, rgb and default colors", () => {
  assert.equal(resolveColor("blue", "x"), "var(--kak-blue, #81a2be)");
  assert.equal(resolveColor("#123456", "x"), "#123456");
  assert.equal(resolveColor("rgb:abcdef", "x"), "#abcdef");
  assert.equal(resolveColor("default", "x"), "x");
  assert.equal(resolveColor(undefined, "x"), "x");
});

test("faceStyle: default colors inherit unless a fallback is given", () => {
  const style = faceStyle(face("default", "default"));
  assert.equal(style.color, "inherit");
  assert.equal(style.background, "transparent");
});

test("faceStyle: surface colors let a host theme default faces from CSS", () => {
  const style = faceStyle(face("default", "default"), undefined, KAKOUNE_SURFACE_COLORS);
  assert.equal(style.color, "var(--kak-face-fg, inherit)");
  assert.equal(style.background, "var(--kak-face-bg, transparent)");
  // A face color still wins over the surface variables.
  assert.equal(faceStyle(face("red", "default"), undefined, KAKOUNE_SURFACE_COLORS).color, "var(--kak-red, #cc6666)");
  // So does the base face.
  assert.equal(faceStyle(face("default", "default"), face("default", "white"), KAKOUNE_SURFACE_COLORS).background, "var(--kak-white, #c5c8c6)");
});

test("faceStyle: reverse swaps default colors for the editor colors with any fallback", () => {
  for (const fallback of [undefined, KAKOUNE_SURFACE_COLORS]) {
    const style = faceStyle(face("default", "default", ["reverse"]), undefined, fallback);
    assert.equal(style.color, "var(--kak-default-bg, Canvas)");
    assert.equal(style.background, "var(--kak-default-fg, CanvasText)");
  }
  const named = faceStyle(face("red", "blue", ["reverse"]));
  assert.equal(named.color, "var(--kak-blue, #81a2be)");
  assert.equal(named.background, "var(--kak-red, #cc6666)");
});
