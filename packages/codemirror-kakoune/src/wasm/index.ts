// CodeMirror 6 extension backed by real Kakoune (compiled to WebAssembly)
// instead of the JavaScript reimplementation in kakoune-core-js.
//
// Kakoune owns the editing semantics: every key goes to Kakoune, and its
// buffer changes, selections and mode are mirrored into CodeMirror, which only
// renders. Edits made through CodeMirror itself (IME, drag and drop, other
// extensions, programmatic dispatches) are forwarded to Kakoune.
//
// With a shell (`KakouneEngine.load({ shell })`), Kakoune can be suspended
// while a shell command runs. Keys keep going to it (queued, like a terminal),
// but edits and selections made through CodeMirror are refused until it is
// done, since their positions would be stale by then.

import {
  Annotation,
  ChangeSet,
  EditorState,
  Facet,
  Prec,
  StateEffect,
  StateField,
  type Extension,
  type Range,
  type StateEffectType,
  type TransactionSpec,
} from "@codemirror/state";
import {
  Decoration,
  drawSelection,
  EditorView,
  showPanel,
  ViewPlugin,
  WidgetType,
  type ViewUpdate,
} from "@codemirror/view";
import {
  charKey,
  keyFromEvent,
  type KakouneEngine,
  type KakouneSelections,
  type KakouneSession,
  type KakouneSessionEvent,
  type KakouneUIMessage,
} from "kakoune-wasm";
import { charAfter, kakouneToSelection, lineChangesToSpecs, selectionToKakoune, toCoord } from "./sync.js";
import { KakouneUI, type KakouneStatus } from "./ui.js";

export { KakouneEngine, type EngineOptions, type KakouneSelections, type KakouneShell } from "kakoune-wasm";
export type { KakouneStatus } from "./ui.js";

export interface KakouneWasmOptions {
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
  renderStatus?: (status: KakouneStatus, view: EditorView) => void;
  /** Receives every UI message (draw_status, menu_show, info_show...). */
  onUIMessage?: (message: KakouneUIMessage, view: EditorView) => void;
  /** Called when Kakoune's input mode changes ("normal", "insert", "prompt"...). */
  onModeChange?: (mode: string, view: EditorView) => void;
  /** Called when Kakoune's selections change (see also {@link kakouneSelectionsField}). */
  onSelectionChange?: (selections: KakouneSelections, view: EditorView) => void;
}

/** Marks transactions that mirror Kakoune's state, so they are not sent back. */
export const kakouneSync = Annotation.define<boolean>();

const optionsFacet = Facet.define<KakouneWasmOptions, KakouneWasmOptions>({
  combine: (values) => values[values.length - 1],
});

const setMode: StateEffectType<string> = StateEffect.define<string>();
const setShellBusy: StateEffectType<boolean> = StateEffect.define<boolean>();
const setSelections: StateEffectType<KakouneSelections> = StateEffect.define<KakouneSelections>();

/**
 * Kakoune's latest selections: inclusive [anchorLine, anchorCol, cursorLine, cursorCol]
 * ranges (0-based lines, UTF-16 columns) and the main index, as Kakoune reported them.
 */
export const kakouneSelectionsField: StateField<KakouneSelections> = StateField.define<KakouneSelections>({
  create: () => ({ main: 0, ranges: [[0, 0, 0, 0]] }),
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setSelections)) value = e.value;
    return value;
  },
});

/** True while a shell command (%sh{}, |, !, $) runs and Kakoune is suspended. */
export const kakouneShellBusyField: StateField<boolean> = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setShellBusy)) value = e.value;
    return value;
  },
  provide: (field) => [
    EditorState.readOnly.from(field),
    EditorView.editorAttributes.from(field, (busy): Record<string, string> => (busy ? { "data-kakoune-shell-busy": "" } : {})),
  ],
});

// Kakoune can't take edits or selections while it is suspended: drop the ones
// made through CodeMirror (a mirrored change from Kakoune is always let through).
const refuseWhileBusy = EditorState.transactionFilter.of((tr) => {
  if (!tr.startState.field(kakouneShellBusyField, false) || tr.annotation(kakouneSync)) return tr;
  if (!tr.docChanged && !tr.selection) return tr;
  return tr.effects.length ? { effects: tr.effects } : [];
});
const setCursors: StateEffectType<{ cursors: number[]; main: number }> = StateEffect.define();

/** Kakoune's current input mode for this editor. */
export const kakouneModeField: StateField<string> = StateField.define<string>({
  create: () => "normal",
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setMode)) value = e.value;
    return value;
  },
});

/** Position of each selection's cursor character (Kakoune selections are inclusive). */
const cursorsField = StateField.define<{ cursors: number[]; main: number }>({
  create: () => ({ cursors: [0], main: 0 }),
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setCursors)) return e.value;
    if (!tr.docChanged) return value;
    return { ...value, cursors: value.cursors.map((p) => tr.changes.mapPos(p, 1)) };
  },
});

class EolCursor extends WidgetType {
  constructor(readonly main: boolean) {
    super();
  }
  eq(other: EolCursor) {
    return other.main === this.main;
  }
  toDOM() {
    const span = document.createElement("span");
    span.className = `cm-kakoune-cursor cm-kakoune-eol-cursor${this.main ? " cm-kakoune-cursor-main" : ""}`;
    span.textContent = " ";
    return span;
  }
}

const selectionMark = Decoration.mark({ class: "cm-kakoune-selection" });
const cursorMark = Decoration.mark({ class: "cm-kakoune-cursor" });
const mainCursorMark = Decoration.mark({ class: "cm-kakoune-cursor cm-kakoune-cursor-main" });

const kakouneDecorations = EditorView.decorations.compute(["selection", cursorsField], (state) => {
  const decos: Range<Decoration>[] = [];
  // `from < to` rather than `!empty`: mapping a range across a deleted region
  // can invert it until Kakoune sends the real selections.
  for (const r of state.selection.ranges) if (r.from < r.to) decos.push(selectionMark.range(r.from, r.to));
  const { cursors, main } = state.field(cursorsField);
  const doc = state.doc;
  cursors.forEach((pos, i) => {
    pos = Math.min(pos, doc.length);
    const next = charAfter(doc, pos);
    const onNewline = pos === doc.length || doc.sliceString(pos, next) === "\n";
    if (onNewline) decos.push(Decoration.widget({ widget: new EolCursor(i === main), side: 1 }).range(pos));
    else decos.push((i === main ? mainCursorMark : cursorMark).range(pos, next));
  });
  return Decoration.set(decos, true);
});

const uis = new WeakMap<EditorView, KakouneUI>();

const kakounePlugin = ViewPlugin.fromClass(
  class {
    session: KakouneSession | null = null;
    private size = { rows: 0, cols: 0 };
    private readonly unsubscribe: () => void;

    constructor(readonly view: EditorView) {
      const { engine } = view.state.facet(optionsFacet);
      // Deferred: the listener can fire from inside an update of another editor.
      const report = (busy: boolean) => queueMicrotask(() => {
        if (view.state.field(kakouneShellBusyField) !== busy) view.dispatch({ effects: setShellBusy.of(busy) });
      });
      this.unsubscribe = engine.onShellBusy(report);
      if (engine.shellBusy) report(true);
      this.open();
    }

    private open() {
      const { engine, bufferName } = this.view.state.facet(optionsFacet);
      this.session = engine.open({
        text: this.view.state.doc.toString(),
        name: bufferName,
        rows: this.size.rows || 24,
        cols: this.size.cols || 80,
        onEvent: (e) => this.onEvent(e),
      });
      this.measure();
    }

    private onEvent(e: KakouneSessionEvent) {
      const view = this.view;
      const options = view.state.facet(optionsFacet);
      if (e.ui) {
        uis.get(view)?.handle(e.ui);
        options.onUIMessage?.(e.ui, view);
        return;
      }
      if (e.exit !== undefined) {
        // `:q` ends the Kakoune client, not the editor: start a fresh one.
        this.session = null;
        queueMicrotask(() => this.open());
        return;
      }

      const spec: TransactionSpec & { effects: StateEffect<unknown>[] } = { annotations: kakouneSync.of(true), effects: [] };
      let doc = view.state.doc;
      if (e.changes) {
        const changes = ChangeSet.of(lineChangesToSpecs(doc, e.changes), doc.length);
        spec.changes = changes;
        doc = changes.apply(doc);
      }
      if (e.selections) {
        const { selection, cursors, mainIndex } = kakouneToSelection(doc, e.selections);
        spec.selection = selection;
        spec.effects.push(setCursors.of({ cursors, main: mainIndex }), setSelections.of(e.selections));
        spec.scrollIntoView = true;
      }
      if (e.mode) spec.effects.push(setMode.of(e.mode));
      view.dispatch(spec);
      // After dispatch, so callbacks see the updated state.
      if (e.selections) options.onSelectionChange?.(e.selections, view);
      if (e.mode) options.onModeChange?.(e.mode, view);
    }

    update(update: ViewUpdate) {
      if (update.geometryChanged) this.measure();
      const session = this.session;
      if (!session) return;

      let selectionChanged = false;
      for (const tr of update.transactions) {
        if (tr.annotation(kakouneSync)) continue;
        if (tr.docChanged) {
          // Forward edits made through CodeMirror. Apply them last to first so
          // that each position is still valid in Kakoune's buffer.
          const edits: Array<[number, number, string]> = [];
          tr.changes.iterChanges((fromA, toA, _fromB, _toB, inserted) => edits.push([fromA, toA, inserted.toString()]));
          for (const [from, to, text] of edits.reverse())
            session.replace(...toCoord(tr.startState.doc, from), ...toCoord(tr.startState.doc, to), text);
        }
        if (tr.selection) selectionChanged = true;
      }
      if (selectionChanged) {
        const sel = update.state.selection;
        session.select(selectionToKakoune(update.state.doc, sel), sel.mainIndex);
      }
    }

    private measure() {
      this.view.requestMeasure({
        read: (view) => ({
          rows: Math.max(1, Math.floor(view.scrollDOM.clientHeight / view.defaultLineHeight)),
          cols: Math.max(1, Math.floor(view.contentDOM.clientWidth / view.defaultCharacterWidth)),
        }),
        write: (size) => {
          if (size.rows === this.size.rows && size.cols === this.size.cols) return;
          this.size = size;
          this.session?.resize(size.rows, size.cols);
        },
      });
    }

    destroy() {
      this.unsubscribe();
      this.session?.close();
      this.session = null;
    }
  },
);

/** The Kakoune session behind an editor, e.g. to run commands: `kakouneSession(view)?.exec("echo hi")`. */
export function kakouneSession(view: EditorView): KakouneSession | null {
  return view.plugin(kakounePlugin)?.session ?? null;
}

function sessionFor(view: EditorView) {
  const session = kakouneSession(view);
  return session && !session.isClosed ? session : null;
}

const inputHandlers = Prec.highest(
  EditorView.domEventHandlers({
    keydown(event, view) {
      const session = sessionFor(view);
      // Let IME composition reach CodeMirror; the result is forwarded as an edit.
      if (!session || event.isComposing || event.keyCode === 229) return false;
      let key = keyFromEvent(event);
      if (key === undefined && [...event.key].length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey)
        key = charKey(event.key);
      if (key === undefined) return false;
      event.preventDefault();
      session.keys(key);
      return true;
    },
    beforeinput(event, view) {
      // Virtual keyboards often skip keydown and only report text input.
      const session = sessionFor(view);
      if (!session || event.isComposing) return false;
      if (event.inputType === "insertText" && event.data) {
        session.keys(...[...event.data].map(charKey));
      } else if (event.inputType === "deleteContentBackward") {
        session.keys("<backspace>");
      } else if (event.inputType === "insertParagraph" || event.inputType === "insertLineBreak") {
        session.keys("<ret>");
      } else {
        return false;
      }
      event.preventDefault();
      return true;
    },
    paste(event, view) {
      const session = sessionFor(view);
      const text = event.clipboardData?.getData("text/plain");
      if (!session || !text) return false;
      event.preventDefault();
      session.paste(text);
      return true;
    },
  }),
);

/**
 * Kakoune's key and input handlers on their own, to place them before the
 * host's own key handlers.
 *
 * `kakouneWasm()` already includes them at `Prec.highest`, but extensions of
 * equal precedence run in config order. An editor that adds `kakouneWasm()`
 * after its own config (e.g. with `StateEffect.appendConfig`) runs its own
 * `Prec.highest` key handlers first, so they also see the keys Kakoune takes
 * (Enter confirming a Kakoune prompt would also continue a Markdown list).
 *
 * Put `kakouneInput()` in the base config, before those handlers. It does
 * nothing while no Kakoune session is active, and the copy inside
 * `kakouneWasm()` is then ignored: CodeMirror keeps the first occurrence of an
 * extension. Keys Kakoune does not take (e.g. Cmd shortcuts on macOS) reach the
 * handlers after it.
 */
export function kakouneInput(): Extension {
  return inputHandlers;
}

const modeAttributes = EditorView.editorAttributes.compute([kakouneModeField], (state) => {
  const mode = state.field(kakouneModeField);
  // data-kakoune-mode keeps the values used by the JavaScript engine's styles.
  return { "data-kakoune-mode": mode === "insert" ? "insert" : "select", "data-kakoune-wasm-mode": mode };
});

const kakounePanel = showPanel.of((view) => {
  const { statusParent, renderStatus } = view.state.facet(optionsFacet);
  const ui = new KakouneUI(view, {
    statusParent,
    renderStatus: renderStatus && ((status) => renderStatus(status, view)),
  });
  uis.set(view, ui);
  return ui;
});

const kakouneTheme = EditorView.baseTheme({
  // Kakoune draws its own selections and cursors.
  "& .cm-selectionLayer, & .cm-cursorLayer": { display: "none" },
  "& .cm-content": { caretColor: "transparent" },
  ".cm-kakoune-selection": { backgroundColor: "var(--kak-selection, rgba(129, 162, 190, 0.3))" },
  ".cm-kakoune-cursor": {
    backgroundColor: "var(--kak-cursor-secondary, rgba(129, 162, 190, 0.6))",
    color: "var(--kak-cursor-fg, inherit)",
  },
  ".cm-kakoune-cursor-main": { backgroundColor: "var(--kak-cursor, rgba(197, 200, 198, 0.75))" },
  ".cm-kakoune-eol-cursor": { display: "inline-block", width: "1ch" },
  "&[data-kakoune-shell-busy] .cm-content": { cursor: "progress" },
  "&[data-kakoune-mode='insert'] .cm-kakoune-cursor": {
    backgroundColor: "transparent",
    boxShadow: "inset 2px 0 0 var(--kak-insert-cursor, currentColor)",
  },
  // An explicit line height: with `normal`, generic monospace rows are shorter
  // than their glyphs, and the status line paints over the last menu row's descenders.
  ".cm-kakoune-panel": { fontFamily: "var(--kak-font, monospace)", whiteSpace: "pre", position: "relative", lineHeight: "var(--kak-line-height, 1.4)" },
  ".cm-kakoune-status": { display: "flex", justifyContent: "space-between", gap: "1ch", padding: "0 0.5ch", overflow: "hidden" },
  ".cm-kakoune-status-left, .cm-kakoune-status-right": { overflow: "hidden", textOverflow: "ellipsis" },
  ".cm-kakoune-status-right": { flexShrink: "0" },
  // Rows are capped at 10 in KakouneUI.renderPromptMenu, so no CSS max-height.
  ".cm-kakoune-prompt-menu": { display: "grid", padding: "0 0.5ch" },
  // `display: grid` above would otherwise beat the UA `[hidden]` rule and keep a
  // dismissed menu on screen; don't rely on the host page to reset it.
  ".cm-kakoune-prompt-menu[hidden], .cm-kakoune-menu[hidden], .cm-kakoune-info[hidden]": { display: "none" },
  ".cm-kakoune-menu, .cm-kakoune-info": {
    position: "absolute",
    zIndex: "200",
    fontFamily: "var(--kak-font, monospace)",
    whiteSpace: "pre",
    lineHeight: "var(--kak-line-height, 1.4)",
    maxWidth: "min(80ch, 100%)",
    overflow: "hidden",
  },
  ".cm-kakoune-info": { padding: "0.25em 1ch", border: "1px solid currentColor", borderRadius: "4px" },
  ".cm-kakoune-info-title": { textAlign: "center", fontWeight: "bold" },
  ".cm-kakoune-menu > *, .cm-kakoune-prompt-menu > *": { padding: "0 0.5ch" },
});

/**
 * Kakoune modal editing for CodeMirror 6, powered by the real Kakoune.
 *
 * @example
 * ```ts
 * import { KakouneEngine, kakouneWasm } from "codemirror-kakoune/wasm";
 *
 * const engine = await KakouneEngine.load();
 * new EditorView({ doc: "hello", extensions: [kakouneWasm({ engine })], parent });
 * ```
 */
export function kakouneWasm(options: KakouneWasmOptions): Extension {
  const extensions: Extension[] = [
    optionsFacet.of(options),
    // Without this CodeMirror keeps only the main range of Kakoune's selections.
    EditorState.allowMultipleSelections.of(true),
    kakouneModeField,
    kakouneSelectionsField,
    kakouneShellBusyField,
    refuseWhileBusy,
    cursorsField,
    kakounePlugin,
    inputHandlers,
    drawSelection(),
    kakouneDecorations,
    modeAttributes,
    kakouneTheme,
  ];
  if (options.statusLine !== false) extensions.push(kakounePanel);
  return extensions;
}
