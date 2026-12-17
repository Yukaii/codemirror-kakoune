// Renders Kakoune's JSON UI protocol into a fixed character-cell grid,
// mirroring the layout of Kakoune's own terminal UI.

import type { RpcMessage } from "./kakoune";

type Color = string; // "default" | "red" | "bright-red" | "#rrggbb" | "rgba:..."
interface Face { fg: Color; bg: Color; underline?: Color; attributes: string[] }
interface Atom { face: Face; contents: string }
type Line = Atom[];
interface Coord { line: number; column: number }

// Terminal palette used for Kakoune's named colors (the default colorscheme
// only uses these, exactly like a terminal would).
const PALETTE: Record<string, string> = {
  black: "#1d1f21", red: "#cc6666", green: "#b5bd68", yellow: "#f0c674",
  blue: "#81a2be", magenta: "#b294bb", cyan: "#8abeb7", white: "#c5c8c6",
  "bright-black": "#666666", "bright-red": "#d54e53", "bright-green": "#b9ca4a",
  "bright-yellow": "#e7c547", "bright-blue": "#7aa6da", "bright-magenta": "#c397d8",
  "bright-cyan": "#70c0b1", "bright-white": "#eaeaea",
};
const DEFAULT_FG = "#c5c8c6";
const DEFAULT_BG = "#1d1f21";

function resolve(color: Color | undefined, fallback: string): string {
  if (!color || color === "default") return fallback;
  if (color.startsWith("#")) return color;
  if (color.startsWith("rgb:")) return `#${color.slice(4)}`;
  if (color.startsWith("rgba:")) {
    const hex = color.slice(5);
    return `#${hex.slice(0, 6)}${hex.slice(6, 8)}`;
  }
  return PALETTE[color] ?? fallback;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  return e;
}

export class Renderer {
  readonly root: HTMLElement;
  private readonly buffer = el("div", "kak-buffer");
  private readonly status = el("div", "kak-status");
  private readonly menu = el("div", "kak-menu");
  private readonly info = el("div", "kak-info");
  private defaultFace: Face = { fg: "default", bg: "default", attributes: [] };
  private rows = 24;
  private cols = 80;
  private cell = { w: 8, h: 16 };
  private statusOnTop = false;
  private menuState: { items: Line[]; anchor: Coord; fg: Face; bg: Face; style: string; selected: number } | null = null;
  private infoState: { title: Line; content: Line[]; anchor: Coord; face: Face; style: string } | null = null;

  constructor(parent: HTMLElement) {
    this.root = el("div", "kak-screen");
    this.root.append(this.buffer, this.status, this.menu, this.info);
    parent.append(this.root);
    this.menu.hidden = this.info.hidden = true;
  }

  /** Measure one character cell of the current font. */
  measure(): { w: number; h: number } {
    const probe = el("span");
    probe.textContent = "M".repeat(100);
    probe.style.visibility = "hidden";
    this.buffer.append(probe);
    const r = probe.getBoundingClientRect();
    probe.remove();
    this.cell = { w: r.width / 100, h: r.height };
    return this.cell;
  }

  setSize(rows: number, cols: number) {
    this.rows = rows;
    this.cols = cols;
  }

  /** Map a client pixel position to a Kakoune (line, column) coordinate. */
  coordAt(clientX: number, clientY: number): Coord {
    const r = this.root.getBoundingClientRect();
    return {
      line: Math.max(0, Math.floor((clientY - r.top) / this.cell.h)),
      column: Math.max(0, Math.floor((clientX - r.left) / this.cell.w)),
    };
  }

  handle(msg: RpcMessage) {
    const p = msg.params as any[];
    switch (msg.method) {
      case "draw": return this.draw(p[0], p[2], p[3]);
      case "draw_status": return this.drawStatus(p[0], p[1], p[3], p[4]);
      case "menu_show":
        this.menuState = { items: p[0], anchor: p[1], fg: p[2], bg: p[3], style: p[4], selected: -1 };
        return this.drawMenu();
      case "menu_select":
        if (this.menuState) this.menuState.selected = p[0];
        return this.drawMenu();
      case "menu_hide":
        this.menuState = null;
        return this.drawMenu();
      case "info_show":
        this.infoState = { title: p[0], content: p[1], anchor: p[2], face: p[3], style: p[4] };
        return this.drawInfo();
      case "info_hide":
        this.infoState = null;
        return this.drawInfo();
      case "set_ui_options":
        this.statusOnTop = (p[0] as Record<string, string>)["terminal_status_on_top"] === "true";
        this.root.classList.toggle("status-top", this.statusOnTop);
        return;
      case "refresh":
        return;
    }
  }

  // --- faces ---------------------------------------------------------------

  private css(face: Face, base: Face = this.defaultFace) {
    let fg = resolve(face.fg, resolve(base.fg, DEFAULT_FG));
    let bg = resolve(face.bg, resolve(base.bg, DEFAULT_BG));
    const attrs = face.attributes ?? [];
    if (attrs.includes("reverse")) [fg, bg] = [bg, fg];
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
      textDecorationColor: face.underline && face.underline !== "default" ? resolve(face.underline, fg) : "",
    };
  }

  private line(atoms: Line, base?: Face, width?: number): HTMLElement {
    const div = el("div", "kak-line");
    let used = 0;
    for (const atom of atoms) {
      const text = atom.contents.replace(/\n$/, " ");
      if (!text) continue;
      const span = el("span");
      span.textContent = text;
      Object.assign(span.style, this.css(atom.face, base));
      div.append(span);
      used += [...text].length;
    }
    if (width !== undefined && used < width) div.append(" ".repeat(width - used));
    return div;
  }

  // --- main areas ----------------------------------------------------------

  private draw(lines: Line[], defaultFace: Face, paddingFace: Face) {
    this.defaultFace = defaultFace;
    Object.assign(this.root.style, this.css(defaultFace, { fg: "default", bg: "default", attributes: [] }));
    const frag = document.createDocumentFragment();
    for (const l of lines) frag.append(this.line(l));
    for (let i = lines.length; i < this.rows - 1; i++)
      frag.append(this.line([{ face: paddingFace, contents: "~" }]));
    this.buffer.replaceChildren(frag);
  }

  private drawStatus(prompt: Line, content: Line, modeLine: Line, face: Face) {
    const left = [...prompt, ...content];
    const leftLen = left.reduce((n, a) => n + [...a.contents].length, 0);
    const modeLen = modeLine.reduce((n, a) => n + [...a.contents].length, 0);
    const row = this.line(left, face);
    const gap = Math.max(1, this.cols - leftLen - modeLen);
    const pad = el("span");
    pad.textContent = " ".repeat(gap);
    row.append(pad, ...this.line(modeLine, face).childNodes);
    Object.assign(row.style, this.css(face));
    this.status.replaceChildren(row);
  }

  // --- menu ----------------------------------------------------------------

  private place(box: HTMLElement, line: number, column: number) {
    box.style.left = `${column * this.cell.w}px`;
    box.style.top = `${line * this.cell.h}px`;
  }

  private drawMenu() {
    const m = this.menuState;
    this.menu.hidden = !m || m.items.length === 0;
    if (!m || this.menu.hidden) return this.drawInfo();
    const width = (l: Line) => l.reduce((n, a) => n + [...a.contents].length, 0);
    const itemWidth = Math.min(this.cols, Math.max(...m.items.map(width)) + 1);
    const statusRow = this.statusOnTop ? 0 : this.rows - 1;

    this.menu.replaceChildren();
    this.menu.className = `kak-menu ${m.style}`;
    Object.assign(this.menu.style, this.css(m.bg));

    if (m.style === "inline") {
      // Vertical list next to the cursor, scrolled to keep the selection visible.
      const height = Math.min(10, m.items.length);
      const start = Math.max(0, Math.min(m.selected - height + 1, m.items.length - height));
      for (let i = start; i < start + height; i++) {
        const row = this.line(m.items[i], i === m.selected ? m.fg : m.bg, itemWidth);
        Object.assign(row.style, this.css(i === m.selected ? m.fg : m.bg));
        this.menu.append(row);
      }
      let line = m.anchor.line + 1;
      if (line + height > this.rows - 1) line = Math.max(0, m.anchor.line - height);
      const column = Math.min(m.anchor.column, Math.max(0, this.cols - itemWidth));
      this.place(this.menu, line + (this.statusOnTop ? 1 : 0), column);
    } else {
      // Prompt/search completions: a grid of columns above the status line.
      const perRow = Math.max(1, Math.floor(this.cols / itemWidth));
      const maxRows = Math.min(10, Math.ceil(m.items.length / perRow));
      const selRow = m.selected < 0 ? 0 : Math.floor(m.selected / perRow);
      const firstRow = Math.max(0, selRow - maxRows + 1);
      this.menu.style.gridTemplateColumns = `repeat(${perRow}, ${itemWidth}ch)`;
      for (let r = firstRow; r < firstRow + maxRows; r++)
        for (let c = 0; c < perRow; c++) {
          const i = r * perRow + c;
          const face = i === m.selected ? m.fg : m.bg;
          const cell = i < m.items.length ? this.line(m.items[i], face, itemWidth) : el("div");
          Object.assign(cell.style, this.css(face));
          this.menu.append(cell);
        }
      this.place(this.menu, this.statusOnTop ? 1 : statusRow - maxRows, 0);
      this.menu.style.width = `${this.cols * this.cell.w}px`;
    }
    this.drawInfo();
  }

  // --- info boxes ----------------------------------------------------------

  private drawInfo() {
    const info = this.infoState;
    this.info.hidden = !info;
    if (!info) return;
    this.info.className = `kak-info ${info.style}`;
    this.info.replaceChildren();
    Object.assign(this.info.style, this.css(info.face));
    this.info.style.left = this.info.style.top = this.info.style.right = this.info.style.bottom = "";

    const title = info.title.reduce((s, a) => s + a.contents, "");
    if (title) {
      const t = el("div", "kak-info-title");
      t.textContent = title;
      this.info.append(t);
    }
    for (const l of info.content) this.info.append(this.line(l, info.face));

    const statusHeight = this.cell.h;
    const menuRect = this.menuState && !this.menu.hidden ? this.menu.getBoundingClientRect() : null;
    switch (info.style) {
      case "prompt": {
        // Bottom right, above the status line (and any prompt menu).
        const rootRect = this.root.getBoundingClientRect();
        const above = menuRect && this.menuState?.style !== "inline" ? rootRect.bottom - menuRect.top : statusHeight;
        this.info.style.right = "0px";
        if (this.statusOnTop) this.info.style.top = `${statusHeight}px`;
        else this.info.style.bottom = `${above}px`;
        break;
      }
      case "modal": {
        this.info.style.left = "50%";
        this.info.style.top = "50%";
        break;
      }
      case "menuDoc": {
        const r = menuRect && this.root.getBoundingClientRect();
        if (menuRect && r) {
          this.info.style.left = `${menuRect.right - r.left + 2}px`;
          this.info.style.top = `${menuRect.top - r.top}px`;
        }
        break;
      }
      default: {
        // inline / inlineAbove / inlineBelow: anchored on the buffer coordinate.
        const lineOffset = this.statusOnTop ? 1 : 0;
        this.place(this.info, info.anchor.line + lineOffset + (info.style === "inlineAbove" ? 0 : 1), info.anchor.column);
        if (info.style === "inlineAbove") this.info.style.transform = "translateY(-100%)";
        else this.info.style.transform = "";
      }
    }
    if (info.style !== "inlineAbove" && info.style !== "modal") this.info.style.transform = "";
    if (info.style === "modal") this.info.style.transform = "translate(-50%, -50%)";
  }
}
