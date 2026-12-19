// Renders the non-buffer parts of Kakoune's UI (status line, prompt,
// completion menus, info boxes) for a CodeMirror 5 editor. The buffer itself is
// rendered by CodeMirror 5.

import type CodeMirror from "codemirror";
import { faceStyle, KAKOUNE_SURFACE_COLORS, type KakouneFace, type KakouneLine, type KakouneUIMessage } from "kakoune-wasm";

interface Coord { line: number; column: number }
interface MenuState { items: KakouneLine[]; anchor: Coord; fg: KakouneFace; bg: KakouneFace; style: string; selected: number }
interface InfoState { title: KakouneLine; content: KakouneLine[]; anchor: Coord; face: KakouneFace; style: string }

/** One `draw_status` message, as given to `renderStatus`. */
export interface KakouneStatus {
  /** Prompt and message, drawn with Kakoune's faces (class `cm-kakoune-status-left`). */
  left: HTMLElement;
  /** Mode line: buffer name, cursor, selection count, mode (class `cm-kakoune-status-right`). */
  right: HTMLElement;
  /** The prompt text (":", "/"...), empty outside prompts. */
  prompt: KakouneLine;
  /** The prompt input or the last message. */
  content: KakouneLine;
  /** Cursor position inside `content` while a prompt is open, otherwise -1. */
  cursorPos: number;
  modeLine: KakouneLine;
  /** Default face of the status line. */
  face: KakouneFace;
}

export interface KakouneCm5UIOptions {
  /** Mount the status line here instead of at the bottom of the editor. */
  statusParent?: HTMLElement;
  /** Draw the status line yourself; the built-in one is not created. */
  renderStatus?: (status: KakouneStatus) => void;
}

const textLength = (line: KakouneLine) => line.reduce((n, a) => n + [...a.contents].length, 0);

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  return e;
}

/** Width of `1ch` in `parent`'s own font, or `fallback` when it can't be measured. */
function chWidth(parent: HTMLElement, fallback: number): number {
  const probe = document.createElement("span");
  probe.style.cssText = "position:absolute;visibility:hidden;width:100ch;height:0;padding:0;border:0";
  parent.append(probe);
  const width = probe.getBoundingClientRect().width / 100;
  probe.remove();
  return width > 0 ? width : fallback;
}

/** Style of a UI surface (status line, menu, info box): its default colors can be themed from CSS. */
const surfaceStyle = (face: KakouneFace) => faceStyle(face, undefined, KAKOUNE_SURFACE_COLORS);

export class KakouneCm5UI {
  readonly dom = el("div", "cm-kakoune-panel");
  private readonly status = el("div", "cm-kakoune-status");
  private readonly promptMenu = el("div", "cm-kakoune-prompt-menu");
  private readonly floatingMenu = el("div", "cm-kakoune-menu");
  private readonly info = el("div", "cm-kakoune-info");
  private readonly wrapper: HTMLElement;
  private readonly scroller: HTMLElement;
  private readonly previousScrollerPaddingBottom: string;
  private readonly renderStatus?: (status: KakouneStatus) => void;
  /** True while the status line sits in the editor and needs room below the last line. */
  private readonly statusInPanel: boolean;
  private menu: MenuState | null = null;
  private infoState: InfoState | null = null;

  constructor(private readonly cm: CodeMirror.Editor, options: KakouneCm5UIOptions = {}) {
    this.wrapper = cm.getWrapperElement();
    this.scroller = cm.getScrollerElement();
    this.previousScrollerPaddingBottom = this.scroller.style.paddingBottom;
    this.renderStatus = options.renderStatus;
    this.statusInPanel = !options.renderStatus && !options.statusParent;
    this.dom.append(this.promptMenu);
    if (this.statusInPanel) {
      this.dom.append(this.status);
    } else if (!options.renderStatus && options.statusParent) {
      // Outside the editor the `.cm-kakoune-wasm` scoped styles no longer apply.
      this.status.classList.add("cm-kakoune-status-detached");
      options.statusParent.append(this.status);
    }
    this.promptMenu.hidden = this.floatingMenu.hidden = this.info.hidden = true;
    this.wrapper.append(this.dom, this.floatingMenu, this.info);
  }

  get panelHeight(): number {
    return this.dom.offsetHeight || 0;
  }

  destroy() {
    this.dom.remove();
    this.status.remove();
    this.floatingMenu.remove();
    this.info.remove();
    this.scroller.style.paddingBottom = this.previousScrollerPaddingBottom;
  }

  handle(msg: KakouneUIMessage) {
    const p = msg.params as never[];
    switch (msg.method) {
      case "draw_status":
        return this.drawStatus(p[0], p[1], p[2], p[3], p[4]);
      case "menu_show":
        this.menu = { items: p[0], anchor: p[1], fg: p[2], bg: p[3], style: p[4], selected: -1 };
        return this.drawMenu();
      case "menu_select":
        if (this.menu) this.menu.selected = p[0];
        return this.drawMenu();
      case "menu_hide":
        this.menu = null;
        return this.drawMenu();
      case "info_show":
        this.infoState = { title: p[0], content: p[1], anchor: p[2], face: p[3], style: p[4] };
        return this.drawInfo();
      case "info_hide":
        this.infoState = null;
        return this.drawInfo();
    }
  }

  private line(atoms: KakouneLine, base?: KakouneFace, cls = "cm-kakoune-line"): HTMLElement {
    const div = el("div", cls);
    for (const atom of atoms) {
      const text = atom.contents.replace(/\n$/, "");
      if (!text) continue;
      const span = document.createElement("span");
      span.textContent = text;
      Object.assign(span.style, faceStyle(atom.face, base));
      div.append(span);
    }
    return div;
  }

  private syncBottomReserve() {
    if (!this.statusInPanel) return;
    const h = this.status.offsetHeight;
    if (h > 0) this.scroller.style.paddingBottom = `${h}px`;
  }

  private drawStatus(
    prompt: KakouneLine,
    content: KakouneLine,
    cursorPos: number,
    modeLine: KakouneLine,
    face: KakouneFace,
  ) {
    const left = this.line([...prompt, ...content], face, "cm-kakoune-status-left");
    const right = this.line(modeLine, face, "cm-kakoune-status-right");
    if (this.renderStatus) {
      this.renderStatus({ left, right, prompt, content, cursorPos, modeLine, face });
      return;
    }
    Object.assign(this.status.style, surfaceStyle(face));
    this.status.replaceChildren(left, right);
    this.syncBottomReserve();
  }

  private drawMenu() {
    const m = this.menu;
    const prompt = !!m && m.style !== "inline" && m.items.length > 0;
    const inline = !!m && m.style === "inline" && m.items.length > 0;
    this.promptMenu.hidden = !prompt;
    this.floatingMenu.hidden = !inline;
    if (m && prompt) this.renderPromptMenu(m);
    if (m && inline) this.renderInlineMenu(m);
    this.drawInfo();
  }

  private charWidth(): number {
    try {
      const width = this.cm.defaultCharWidth();
      if (width && width > 0) return width;
    } catch { /* ignore */ }
    return 8;
  }

  /** Prompt/search completions: a grid of candidates above the status line. */
  private renderPromptMenu(m: MenuState) {
    const width = Math.max(...m.items.map(textLength)) + 2;
    // The menu's own font may differ from the editor's: measure its `ch`.
    const ch = chWidth(this.promptMenu, this.charWidth());
    const cols = Math.max(1, Math.floor(this.wrapper.clientWidth / (ch * width)));
    const rows = Math.min(10, Math.ceil(m.items.length / cols));
    const selRow = m.selected < 0 ? 0 : Math.floor(m.selected / cols);
    const first = Math.max(0, selRow - rows + 1);
    this.promptMenu.style.gridTemplateColumns = `repeat(${cols}, ${width}ch)`;
    Object.assign(this.promptMenu.style, surfaceStyle(m.bg));
    this.promptMenu.replaceChildren();
    for (let i = first * cols; i < Math.min(m.items.length, (first + rows) * cols); i++) {
      const face = i === m.selected ? m.fg : m.bg;
      const item = this.line(m.items[i], face);
      Object.assign(item.style, faceStyle(face));
      this.promptMenu.append(item);
    }
  }

  /** Insert-mode completions: a list next to the main cursor. */
  private renderInlineMenu(m: MenuState) {
    const height = Math.min(10, m.items.length);
    const start = Math.max(0, Math.min(m.selected - height + 1, m.items.length - height));
    Object.assign(this.floatingMenu.style, surfaceStyle(m.bg));
    this.floatingMenu.replaceChildren();
    for (let i = start; i < start + height; i++) {
      const face = i === m.selected ? m.fg : m.bg;
      const item = this.line(m.items[i], face);
      Object.assign(item.style, faceStyle(face));
      this.floatingMenu.append(item);
    }
    this.placeAtCursor(this.floatingMenu, true);
  }

  private drawInfo() {
    const info = this.infoState;
    this.info.hidden = !info;
    if (!info) return;
    this.info.className = `cm-kakoune-info cm-kakoune-info-${info.style}`;
    this.info.replaceChildren();
    Object.assign(this.info.style, surfaceStyle(info.face), { left: "", right: "", top: "", bottom: "" });
    if (textLength(info.title)) this.info.append(this.line(info.title, info.face, "cm-kakoune-info-title"));
    for (const l of info.content) this.info.append(this.line(l, info.face));

    if (info.style === "prompt" || info.style === "modal") {
      // Like the terminal UI: bottom right, above the status line and prompt menu.
      this.info.style.right = "0";
      // From the panel's real top edge: the host may have put elements below it.
      const outer = this.wrapper.getBoundingClientRect();
      this.info.style.bottom = `${Math.max(0, outer.bottom - this.dom.getBoundingClientRect().top)}px`;
    } else if (info.style === "menuDoc" && !this.floatingMenu.hidden) {
      this.info.style.left = `${this.floatingMenu.offsetLeft + this.floatingMenu.offsetWidth}px`;
      this.info.style.top = `${this.floatingMenu.offsetTop}px`;
    } else {
      this.placeAtCursor(this.info, info.style !== "inlineAbove");
    }
  }

  /** Kakoune anchors inline popups in its own window coordinates; use CodeMirror's main cursor instead. */
  private placeAtCursor(box: HTMLElement, below: boolean) {
    let coords: { left: number; top: number; bottom: number };
    try {
      coords = this.cm.cursorCoords(true, "window");
    } catch {
      return;
    }
    const outer = this.wrapper.getBoundingClientRect();
    box.style.left = `${Math.max(0, coords.left - outer.left)}px`;
    if (below) box.style.top = `${coords.bottom - outer.top}px`;
    else box.style.bottom = `${outer.bottom - coords.top}px`;
  }
}
