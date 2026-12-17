// Kakoune faces -> CSS. Named colors are terminal colors: the frontend owns
// the palette, exactly like a terminal does. Each one can be overridden with a
// CSS variable, e.g. --kak-blue.

import type { KakouneColor, KakouneFace } from "./engine.js";

export const KAKOUNE_PALETTE: Record<string, string> = {
  black: "#1d1f21", red: "#cc6666", green: "#b5bd68", yellow: "#f0c674",
  blue: "#81a2be", magenta: "#b294bb", cyan: "#8abeb7", white: "#c5c8c6",
  "bright-black": "#666666", "bright-red": "#d54e53", "bright-green": "#b9ca4a",
  "bright-yellow": "#e7c547", "bright-blue": "#7aa6da", "bright-magenta": "#c397d8",
  "bright-cyan": "#70c0b1", "bright-white": "#eaeaea",
};

/** Resolve a Kakoune color to CSS, or `fallback` for "default". */
export function resolveColor(color: KakouneColor | undefined, fallback: string): string {
  if (!color || color === "default") return fallback;
  if (color.startsWith("#")) return color;
  if (color.startsWith("rgb:")) return `#${color.slice(4)}`;
  if (color.startsWith("rgba:")) return `#${color.slice(5)}`;
  const named = KAKOUNE_PALETTE[color];
  return named ? `var(--kak-${color}, ${named})` : fallback;
}

/** Inline style for a face; "default" colors fall back to `base` (then `fallback`). */
export function faceStyle(
  face: KakouneFace,
  base?: KakouneFace,
  fallback: { fg: string; bg: string } = { fg: "inherit", bg: "transparent" },
): Partial<CSSStyleDeclaration> {
  let fg = resolveColor(face.fg, resolveColor(base?.fg, fallback.fg));
  let bg = resolveColor(face.bg, resolveColor(base?.bg, fallback.bg));
  const attrs = face.attributes ?? [];
  if (attrs.includes("reverse")) {
    // "inherit"/"transparent" cannot be swapped meaningfully; use the editor colors.
    [fg, bg] = [bg === "transparent" ? "var(--kak-default-bg, Canvas)" : bg, fg === "inherit" ? "var(--kak-default-fg, CanvasText)" : fg];
  }
  const decorations: string[] = [];
  if (attrs.some((a) => a.endsWith("underline"))) decorations.push("underline");
  if (attrs.includes("strikethrough")) decorations.push("line-through");
  return {
    color: fg,
    background: bg,
    fontWeight: attrs.includes("bold") ? "bold" : "",
    fontStyle: attrs.includes("italic") ? "italic" : "",
    opacity: attrs.includes("dim") ? "0.6" : "",
    textDecoration: decorations.join(" "),
    textDecorationStyle: attrs.includes("curly_underline") ? "wavy" : attrs.includes("double_underline") ? "double" : "",
  };
}
