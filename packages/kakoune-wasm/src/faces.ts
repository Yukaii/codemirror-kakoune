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

/**
 * Fallback colors for the surfaces of Kakoune's UI (status line, menus, info
 * boxes): what a "default" face color becomes there. A host themes these
 * surfaces from CSS by setting the variables, e.g.
 * `.cm-kakoune-info { --kak-face-bg: white }`, since the inline face style
 * would win over a plain `background` rule.
 */
export const KAKOUNE_SURFACE_COLORS: { fg: string; bg: string } = {
  fg: "var(--kak-face-fg, inherit)",
  bg: "var(--kak-face-bg, transparent)",
};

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
    // A default color cannot be swapped meaningfully; use the editor colors.
    [fg, bg] = [
      bg === fallback.bg ? "var(--kak-default-bg, Canvas)" : bg,
      fg === fallback.fg ? "var(--kak-default-fg, CanvasText)" : fg,
    ];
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
