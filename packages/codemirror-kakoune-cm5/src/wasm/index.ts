// CodeMirror 5 integration backed by real Kakoune (compiled to WebAssembly)
// instead of the JavaScript reimplementation in kakoune-core-js.
//
// Kakoune owns the editing semantics: every key goes to Kakoune, and its
// buffer changes, selections and mode are mirrored into CodeMirror 5, which
// only renders. Edits made through CodeMirror itself (IME, drag and drop,
// programmatic calls) are forwarded to Kakoune.
//
// With a shell (`KakouneEngine.load({ shell })`), Kakoune can be suspended
// while a shell command runs. Keys keep going to it (queued, like a terminal),
// but edits and selections made through CodeMirror are refused until it is
// done, since their positions would be stale by then.

import type CodeMirror from "codemirror";
import {
  charKey,
  isTextKey,
  keyFromEvent,
  type KakouneEngine,
  type KakouneHostCommand,
  type KakouneSelections,
  type KakouneSession,
  type KakouneSessionEvent,
  type KakouneUIMessage,
} from "kakoune-wasm";
import {
  charAfter,
  comparePos,
  kakouneToSelection,
  lineChangeToEdit,
  selectionSignature,
  selectionToKakoune,
  type CmPos,
} from "./sync.js";
import { KakouneCm5UI, type KakouneStatus } from "./ui.js";

export {
  KakouneEngine,
  type EngineOptions,
  type KakouneHostCommand,
  type KakouneSelections,
  type KakouneShell,
} from "kakoune-wasm";
export type { KakouneStatus } from "./ui.js";

export interface KakouneWasmCm5Options {
  /** A loaded engine (`await KakouneEngine.load()`); one engine can serve many editors. */
  engine: KakouneEngine;
  /**
   * Kakoune buffer name. A file-like name ("notes.md") lets Kakoune's
   * BufCreate hooks set the filetype, when the engine loads the kakrc.
   */
  bufferName?: string;
  /** Show Kakoune's status line, prompt, menus and info boxes. Default true. */
  statusLine?: boolean;
  /**
   * Mount the status line in this element (e.g. the app's own status bar)
   * instead of at the bottom of the editor. The prompt completion menu,
   * insert-mode menu and info boxes stay in the editor.
   */
  statusParent?: HTMLElement;
  /**
   * Draw the status line yourself. When set, the built-in status line is not
   * created (and `statusParent` is ignored); `left` and `right` are ready-made
   * elements styled with Kakoune's faces, which can be appended as they are.
   * Menus and info boxes are still drawn. Needs `statusLine` to be true.
   */
  renderStatus?: (status: KakouneStatus, cm: CodeMirror.Editor) => void;
  /**
   * Handles `:w`, `:q`, `:e`, `:b` and the like, which never do anything by
   * themselves: the editor always shows the same document. Return true for a
   * command that you have done. For anything else an error is shown, as for all
   * of them without `onCommand`, so that no command is ignored in silence.
   * It may return a Promise: `:wq` only calls it with "quit" once "write" is done.
   */
  onCommand?: (command: KakouneHostCommand, cm: CodeMirror.Editor) => boolean | PromiseLike<boolean>;
  /**
   * Kakoune could not open a session, or failed, which leaves the engine
   * unusable. The handle is destroyed by then: `cm` is as it was without
   * Kakoune, with its text. Load another engine and call `kakouneWasm()` again
   * to go on, or fall back on another key map.
   *
   * Without it, `kakouneWasm()` throws an error that it knows at once, and
   * others are logged.
   */
  onError?: (error: unknown, cm: CodeMirror.Editor) => void;
  /** Receives every UI message (draw_status, menu_show, info_show...). */
  onUIMessage?: (message: KakouneUIMessage, cm: CodeMirror.Editor) => void;
  /** Called when Kakoune's input mode changes ("normal", "insert", "prompt"...). */
  onModeChange?: (mode: string, cm: CodeMirror.Editor) => void;
  /**
   * Called when Kakoune's selections change. Use this (or `handle.selections`)
   * rather than `cm.listSelections()` to count selections: by default CodeMirror 5
   * merges selections that touch, which Kakoune keeps apart.
   */
  onSelectionChange?: (selections: KakouneSelections, cm: CodeMirror.Editor) => void;
}

export interface KakouneWasmCm5Handle {
  /** The active Kakoune session, or null while restarting after `:q`, and after `destroy()` or an error. */
  readonly session: KakouneSession | null;
  /** Kakoune's current input mode ("normal", "insert", "prompt"...). */
  readonly mode: string;
  /**
   * Kakoune's latest selections (inclusive [anchorLine, anchorCol, cursorLine, cursorCol]
   * ranges, the same 0-based lines and UTF-16 columns as CodeMirror 5) and the main index.
   */
  readonly selections: KakouneSelections;
  /** True while a shell command (%sh{}, |, !, $) runs and Kakoune is suspended. */
  readonly shellBusy: boolean;
  /** Detach listeners, remove UI/marks, restore keyMap, and close the Kakoune session. */
  destroy(): void;
}

/** Origin string used for changes and selection updates mirrored from Kakoune. */
export const KAKOUNE_SYNC_ORIGIN = "+kakoune-sync";

const STYLE_ATTR = "data-kakoune-wasm-cm5";

const BASE_CSS = `
.cm-kakoune-wasm .CodeMirror-cursors { display: none; }
.cm-kakoune-wasm .CodeMirror-selected { background: transparent !important; }
.cm-kakoune-wasm .cm-kakoune-selection { background-color: var(--kak-selection, rgba(129, 162, 190, 0.3)); }
.cm-kakoune-wasm .cm-kakoune-cursor {
  background-color: var(--kak-cursor-secondary, rgba(129, 162, 190, 0.6));
  color: var(--kak-cursor-fg, inherit);
}
.cm-kakoune-wasm .cm-kakoune-cursor-main { background-color: var(--kak-cursor, rgba(197, 200, 198, 0.75)); }
.cm-kakoune-wasm .cm-kakoune-eol-cursor { display: inline-block; width: 1ch; }
.cm-kakoune-wasm[data-kakoune-shell-busy] .CodeMirror-lines { cursor: progress; }
.cm-kakoune-wasm[data-kakoune-mode='insert'] .cm-kakoune-cursor {
  background-color: transparent;
  box-shadow: inset 2px 0 0 var(--kak-insert-cursor, currentColor);
}
/* An explicit line height: with \`normal\`, generic monospace rows are shorter
 * than their glyphs, and the status line paints over the last menu row's descenders. */
.cm-kakoune-wasm .cm-kakoune-panel {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 150;
  font-family: var(--kak-font, monospace);
  white-space: pre;
  line-height: var(--kak-line-height, 1.4);
}
.cm-kakoune-status.cm-kakoune-status-detached {
  font-family: var(--kak-font, monospace);
  white-space: pre;
  line-height: var(--kak-line-height, 1.4);
  min-width: 0;
}
.cm-kakoune-wasm .cm-kakoune-status,
.cm-kakoune-status.cm-kakoune-status-detached {
  display: flex;
  justify-content: space-between;
  gap: 1ch;
  padding: 0 0.5ch;
  overflow: hidden;
}
.cm-kakoune-wasm .cm-kakoune-status-left,
.cm-kakoune-wasm .cm-kakoune-status-right,
.cm-kakoune-status-detached .cm-kakoune-status-left,
.cm-kakoune-status-detached .cm-kakoune-status-right { overflow: hidden; text-overflow: ellipsis; }
.cm-kakoune-wasm .cm-kakoune-status-right,
.cm-kakoune-status-detached .cm-kakoune-status-right { flex-shrink: 0; }
/* Rows are capped at 10 in KakouneCm5UI.renderPromptMenu, so no CSS max-height. */
.cm-kakoune-wasm .cm-kakoune-prompt-menu { display: grid; padding: 0 0.5ch; }
.cm-kakoune-wasm .cm-kakoune-prompt-menu[hidden],
.cm-kakoune-wasm .cm-kakoune-menu[hidden],
.cm-kakoune-wasm .cm-kakoune-info[hidden] { display: none; }
.cm-kakoune-wasm .cm-kakoune-menu,
.cm-kakoune-wasm .cm-kakoune-info {
  position: absolute;
  z-index: 200;
  font-family: var(--kak-font, monospace);
  white-space: pre;
  line-height: var(--kak-line-height, 1.4);
  max-width: min(80ch, 100%);
  overflow: hidden;
}
.cm-kakoune-wasm .cm-kakoune-info { padding: 0.25em 1ch; border: 1px solid currentColor; border-radius: 4px; }
.cm-kakoune-wasm .cm-kakoune-info-title { text-align: center; font-weight: bold; }
.cm-kakoune-wasm .cm-kakoune-menu > *,
.cm-kakoune-wasm .cm-kakoune-prompt-menu > * { padding: 0 0.5ch; }
`;

function ensureStyles() {
  if (typeof document === "undefined" || !document.head) return;
  if (document.head.querySelector(`style[${STYLE_ATTR}]`)) return;
  const style = document.createElement("style");
  style.setAttribute(STYLE_ATTR, "");
  style.textContent = BASE_CSS;
  document.head.append(style);
}

const handles = new WeakMap<CodeMirror.Editor, KakouneWasmCm5Handle>();

/** The Kakoune session behind a CodeMirror 5 editor, e.g. `kakouneSession(cm)?.exec("echo hi")`. */
export function kakouneSession(cm: CodeMirror.Editor): KakouneSession | null {
  return handles.get(cm)?.session ?? null;
}

/**
 * Kakoune modal editing for CodeMirror 5, powered by the real Kakoune.
 *
 * @example
 * ```ts
 * import CodeMirror from "codemirror";
 * import { KakouneEngine, kakouneWasm } from "codemirror-kakoune-cm5/wasm";
 *
 * const engine = await KakouneEngine.load();
 * const cm = CodeMirror(document.querySelector("#editor")!, { value: "hello" });
 * kakouneWasm(cm, { engine });
 * ```
 */
export function kakouneWasm(cm: CodeMirror.Editor, options: KakouneWasmCm5Options): KakouneWasmCm5Handle {
  // Replace any previous wasm session attached to the same editor.
  handles.get(cm)?.destroy();

  ensureStyles();

  const wrapper = cm.getWrapperElement();
  const scroller = cm.getScrollerElement();
  const inputField = cm.getInputField();
  wrapper.classList.add("cm-kakoune-wasm");

  // Kakoune keeps adjacent selections (`s.` gives one per character) apart;
  // CodeMirror 5 merges touching ranges unless this option is on.
  let originalSelectionsMayTouch: boolean | undefined;
  try {
    originalSelectionsMayTouch = !!cm.getOption("selectionsMayTouch");
    if (!originalSelectionsMayTouch) cm.setOption("selectionsMayTouch", true);
  } catch {
    originalSelectionsMayTouch = undefined;
  }

  let originalKeyMap: string | undefined;
  try {
    const currentKeyMap = cm.getOption("keyMap");
    if (currentKeyMap && currentKeyMap !== "default") {
      originalKeyMap = currentKeyMap;
      cm.setOption("keyMap", "default");
    }
  } catch {
    // Ignore if getOption/setOption is unavailable
  }

  const renderStatus = options.renderStatus;
  const ui = options.statusLine !== false
    ? new KakouneCm5UI(cm, {
      statusParent: options.statusParent,
      renderStatus: renderStatus && ((status) => renderStatus(status, cm)),
    })
    : null;

  let session: KakouneSession | null = null;
  let mode = "normal";
  let selections: KakouneSelections = { main: 0, ranges: [[0, 0, 0, 0]] };
  let shellBusy = false;
  let syncing = false;
  let destroyed = false;
  let markers: CodeMirror.TextMarker[] = [];
  let size = { rows: 0, cols: 0 };
  let lastMirroredSig: string | null = null;

  function setModeAttrs(nextMode: string) {
    mode = nextMode;
    // data-kakoune-mode keeps the values used by the JavaScript engine's styles.
    wrapper.dataset.kakouneMode = mode === "insert" ? "insert" : "select";
    wrapper.dataset.kakouneWasmMode = mode;
  }

  function setShellBusy(busy: boolean) {
    if (shellBusy === busy) return;
    shellBusy = busy;
    if (busy) wrapper.setAttribute("data-kakoune-shell-busy", "");
    else wrapper.removeAttribute("data-kakoune-shell-busy");
  }

  setModeAttrs(mode);
  if (options.engine.shellBusy) setShellBusy(true);

  const unsubscribeBusy = options.engine.onShellBusy((busy) => {
    // Deferred: the listener can fire from inside an update of another editor.
    queueMicrotask(() => {
      if (!destroyed) setShellBusy(busy);
    });
  });

  function clearMarkers() {
    for (const marker of markers) marker.clear();
    markers = [];
  }

  function renderMarks(ranges: Array<{ anchor: CmPos; head: CmPos }>, cursors: CmPos[], mainIndex: number) {
    clearMarkers();
    const doc = cm.getDoc();
    for (const r of ranges) {
      const [from, to] = comparePos(r.anchor, r.head) <= 0 ? [r.anchor, r.head] : [r.head, r.anchor];
      if (comparePos(from, to) < 0) {
        markers.push(doc.markText(from, to, { className: "cm-kakoune-selection" }));
      }
    }
    const lineCount = doc.lineCount();
    cursors.forEach((rawPos, i) => {
      const line = Math.min(rawPos.line, Math.max(0, lineCount - 1));
      const text = doc.getLine(line) ?? "";
      const pos: CmPos = { line, ch: Math.min(rawPos.ch, text.length) };
      const isMain = i === mainIndex;
      if (pos.ch >= text.length) {
        const span = document.createElement("span");
        span.className = `cm-kakoune-cursor cm-kakoune-eol-cursor${isMain ? " cm-kakoune-cursor-main" : ""}`;
        span.textContent = " ";
        markers.push(doc.setBookmark(pos, { widget: span, insertLeft: false }));
      } else {
        const next = charAfter(doc, pos);
        const className = isMain ? "cm-kakoune-cursor cm-kakoune-cursor-main" : "cm-kakoune-cursor";
        markers.push(doc.markText(pos, next, { className }));
      }
    });
  }

  function activeSession(): KakouneSession | null {
    return session && !session.isClosed ? session : null;
  }

  function measure() {
    if (destroyed) return;
    let lineHeight = 16;
    let charWidth = 8;
    try {
      const h = cm.defaultTextHeight();
      if (h && h > 0) lineHeight = h;
    } catch { /* ignore */ }
    try {
      const w = cm.defaultCharWidth();
      if (w && w > 0) charWidth = w;
    } catch { /* ignore */ }
    const availHeight = Math.max(0, scroller.clientHeight - (ui?.panelHeight ?? 0));
    const rows = Math.max(1, Math.floor(availHeight / lineHeight));
    const cols = Math.max(1, Math.floor(scroller.clientWidth / charWidth));
    if (rows === size.rows && cols === size.cols) return;
    size = { rows, cols };
    session?.resize(rows, cols);
  }

  /** An exception in a callback of the host does not cost the rest of an event. */
  function notify(callback: () => void) {
    try {
      callback();
    } catch (e) {
      console.error("[codemirror-kakoune-cm5]", e);
    }
  }

  function onEvent(e: KakouneSessionEvent) {
    if (destroyed) return;
    if (e.ui) {
      ui?.handle(e.ui);
      options.onUIMessage?.(e.ui, cm);
      return;
    }
    if (e.exit !== undefined) {
      // Kakoune's client quit, or its buffer was deleted: go on with a fresh
      // one, from the document.
      session = null;
      queueMicrotask(() => {
        if (destroyed) return;
        open();
        lastMirroredSig = null;
        onCursorActivity();
      });
      return;
    }

    syncing = true;
    try {
      cm.operation(() => {
        const doc = cm.getDoc();
        if (e.changes) {
          for (const change of [...e.changes].reverse()) {
            const edit = lineChangeToEdit(doc, change);
            doc.replaceRange(edit.text, edit.from, edit.to, KAKOUNE_SYNC_ORIGIN);
          }
        }
        if (e.selections) {
          const converted = kakouneToSelection(doc, e.selections);
          doc.setSelections(converted.ranges, converted.mainIndex, { origin: KAKOUNE_SYNC_ORIGIN });
          renderMarks(converted.ranges, converted.cursors, converted.mainIndex);
          const mainRange = converted.ranges[converted.mainIndex];
          // Not for another person's edit: someone may be reading elsewhere.
          if (mainRange && e.input) cm.scrollIntoView(mainRange.head);
          const current = doc.listSelections();
          lastMirroredSig = selectionSignature(selectionToKakoune(doc, current), converted.mainIndex);
          selections = e.selections;
          notify(() => options.onSelectionChange?.(selections, cm));
        }
        if (e.mode) {
          setModeAttrs(e.mode);
          notify(() => options.onModeChange?.(mode, cm));
        }
      });
    } finally {
      syncing = false;
    }
  }

  function open() {
    session = options.engine.open({
      text: cm.getValue(),
      name: options.bufferName,
      rows: size.rows || 24,
      cols: size.cols || 80,
      onEvent,
      onCommand: (command) => (options.onCommand ? options.onCommand(command, cm) : false),
      onError: failed,
    });
    measure();
  }

  function failed(error: unknown) {
    if (destroyed) return;
    handle.destroy();
    if (options.onError) options.onError(error, cm);
    else console.error("[codemirror-kakoune-cm5]", error);
  }

  const onKeydown = (_instance: CodeMirror.Editor, event: KeyboardEvent) => {
    const s = activeSession();
    // Let IME composition reach CodeMirror; the result is forwarded as an edit.
    if (!s || event.isComposing || event.keyCode === 229) return;
    // Where text is typed, Option on a Mac types `[`, `|`, `@` and the like.
    const text = ["insert", "prompt"].includes(mode) || mode.startsWith("next-key") || undefined;
    const key = keyFromEvent(event, { text }) ?? (isTextKey(event) ? charKey(event.key) : undefined);
    if (key === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();
    void s.keys(key);
  };

  const onBeforeInput = (event: Event) => {
    // Virtual keyboards often skip keydown and only report text input.
    const s = activeSession();
    const input = event as InputEvent;
    if (!s || input.isComposing) return;
    if (input.inputType === "insertText" && input.data) {
      void s.keys([...input.data].map(charKey).join(""));
    } else if (input.inputType === "deleteContentBackward") {
      void s.keys("<backspace>");
    } else if (input.inputType === "insertParagraph" || input.inputType === "insertLineBreak") {
      void s.keys("<ret>");
    } else {
      return;
    }
    event.preventDefault();
  };

  const onPaste = (_instance: CodeMirror.Editor, event: ClipboardEvent) => {
    const s = activeSession();
    const text = event.clipboardData?.getData("text/plain");
    // A handler that the host added before took it.
    if (!s || !text || event.defaultPrevented) return;
    event.preventDefault();
    // As CodeMirror does; Kakoune would keep each "\r".
    void s.paste(text.replace(/\r\n?/g, "\n"));
  };

  const onBeforeChange = (_instance: CodeMirror.Editor, change: CodeMirror.EditorChangeCancellable) => {
    if (syncing || change.origin === KAKOUNE_SYNC_ORIGIN) return;
    if (shellBusy) change.cancel();
  };

  const onChanges = (_instance: CodeMirror.Editor, changes: CodeMirror.EditorChange[]) => {
    const s = activeSession();
    // Not `syncing`: the host may edit in a callback, and Kakoune's own changes have an origin.
    if (!s) return;
    if (s.pendingEvents.some((e) => e.changes) && changes.every((change) => change.origin !== KAKOUNE_SYNC_ORIGIN)) {
      catchUp(s, changes);
      return;
    }
    let forwarded = false;
    for (const change of changes) {
      if (change.origin === KAKOUNE_SYNC_ORIGIN) continue;
      forwarded = true;
      void s.replace(
        change.from.line,
        change.from.ch,
        change.to.line,
        change.to.ch,
        change.text.join("\n"),
      );
    }
    if (forwarded) lastMirroredSig = null;
  };

  /**
   * Makes edits again that were made before Kakoune's last changes got here,
   * while another editor of the engine got its events: Kakoune's text is ahead
   * of the one that their positions are for.
   */
  function catchUp(s: KakouneSession, changes: CodeMirror.EditorChange[]) {
    const doc = cm.getDoc();
    const places: Array<Record<"from" | "to", CodeMirror.TextMarker<CodeMirror.Position>>> = [];
    cm.operation(() => {
      syncing = true;
      for (const { from, text, removed } of [...changes].reverse()) {
        const end = { line: from.line + text.length - 1, ch: text[text.length - 1].length + (text.length === 1 ? from.ch : 0) };
        const last = removed![removed!.length - 1];
        doc.replaceRange(removed!.join("\n"), from, end, KAKOUNE_SYNC_ORIGIN);
        const to = { line: from.line + removed!.length - 1, ch: last.length + (removed!.length === 1 ? from.ch : 0) };
        places.unshift({ from: doc.setBookmark(from), to: doc.setBookmark(to) });
      }
      s.flush();
      syncing = false;
    });
    // On its own: the first operation may scroll to a line that this deletes.
    cm.operation(() => {
      changes.forEach(({ text, origin }, i) => {
        const { from, to } = places[i];
        // What Kakoune deleted meanwhile may have taken the place with it.
        const start = from.find() ?? to.find() ?? { line: 0, ch: 0 };
        doc.replaceRange(text.join("\n"), start, to.find() ?? start, origin);
        from.clear();
        to.clear();
      });
    });
  }

  const onBeforeSelectionChange = (_instance: CodeMirror.Editor, obj: CodeMirror.EditorSelectionChange) => {
    if (syncing || obj.origin === KAKOUNE_SYNC_ORIGIN) return;
    if (shellBusy) obj.update(cm.listSelections());
  };

  const onCursorActivity = () => {
    const s = activeSession();
    if (syncing || !s || shellBusy) return;
    const doc = cm.getDoc();
    const ranges = doc.listSelections();
    const primaryAnchor = doc.getCursor("anchor");
    const primaryHead = doc.getCursor("head");
    const mainIndex = Math.max(
      0,
      ranges.findIndex((r) => comparePos(r.anchor, primaryAnchor) === 0 && comparePos(r.head, primaryHead) === 0),
    );
    const kakRanges = selectionToKakoune(doc, ranges);
    const sig = selectionSignature(kakRanges, mainIndex);
    if (sig === lastMirroredSig) return;
    lastMirroredSig = sig;
    void s.select(kakRanges, mainIndex);
  };

  const onRefresh = () => measure();

  cm.on("keydown", onKeydown);
  cm.on("paste", onPaste);
  cm.on("beforeChange", onBeforeChange);
  cm.on("changes", onChanges);
  cm.on("beforeSelectionChange", onBeforeSelectionChange);
  cm.on("cursorActivity", onCursorActivity);
  cm.on("refresh", onRefresh);
  inputField.addEventListener("beforeinput", onBeforeInput);

  let resizeObserver: ResizeObserver | null = null;
  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(() => measure());
    resizeObserver.observe(wrapper);
  }

  const handle: KakouneWasmCm5Handle = {
    get session() {
      return session;
    },
    get mode() {
      return mode;
    },
    get selections() {
      return selections;
    },
    get shellBusy() {
      return shellBusy;
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      unsubscribeBusy();
      resizeObserver?.disconnect();
      cm.off("keydown", onKeydown);
      cm.off("paste", onPaste);
      cm.off("beforeChange", onBeforeChange);
      cm.off("changes", onChanges);
      cm.off("beforeSelectionChange", onBeforeSelectionChange);
      cm.off("cursorActivity", onCursorActivity);
      cm.off("refresh", onRefresh);
      inputField.removeEventListener("beforeinput", onBeforeInput);
      clearMarkers();
      ui?.destroy();
      session?.close();
      session = null;
      wrapper.classList.remove("cm-kakoune-wasm");
      delete wrapper.dataset.kakouneMode;
      delete wrapper.dataset.kakouneWasmMode;
      wrapper.removeAttribute("data-kakoune-shell-busy");
      if (originalSelectionsMayTouch === false) {
        try {
          cm.setOption("selectionsMayTouch", false);
        } catch {
          // Ignore if setOption is unavailable
        }
      }
      if (originalKeyMap !== undefined) {
        try {
          cm.setOption("keyMap", originalKeyMap);
        } catch {
          // Ignore if setOption is unavailable
        }
      }
      if (handles.get(cm) === handle) handles.delete(cm);
    },
  };

  handles.set(cm, handle);
  open();
  const { error } = session!;
  if (error !== undefined && !options.onError) {
    handle.destroy();
    throw error;
  }
  return handle;
}
