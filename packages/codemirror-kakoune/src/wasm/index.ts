// CodeMirror 6 extension backed by real Kakoune (compiled to WebAssembly)
// instead of the JavaScript reimplementation in kakoune-core-js.
//
// Kakoune owns the editing semantics: every key goes to Kakoune, and its
// buffer changes, selections and mode are mirrored into CodeMirror, which only
// renders. Edits made through CodeMirror itself (IME, drag and drop, other
// extensions, programmatic dispatches) are forwarded to Kakoune. When the two
// disagree (a transaction filter changed or dropped a mirrored edit), the
// CodeMirror document is right and Kakoune's buffer is corrected.
//
// With a shell (`KakouneEngine.load({ shell })`), Kakoune can be suspended
// while a shell command runs. Keys keep going to it (queued, like a terminal),
// but edits and selections made through CodeMirror are refused until it is
// done, since their positions would be stale by then.

import { isolateHistory } from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";
import {
  Annotation,
  ChangeSet,
  EditorState,
  Facet,
  Prec,
  StateEffect,
  StateField,
  Text,
  Transaction,
  type ChangeDesc,
  type Extension,
  type Range,
  type StateEffectType,
  type TransactionSpec,
} from "@codemirror/state";
import {
  Decoration,
  drawSelection,
  EditorView,
  logException,
  runScopeHandlers,
  showPanel,
  ViewPlugin,
  WidgetType,
  type ViewUpdate,
} from "@codemirror/view";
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
import { compositionObserver, isComposedInput, refuseInput } from "../composition.js";
import { PromptInput } from "./prompt-input.js";
import {
  charAfter,
  convertLineBreaks,
  diffTexts,
  isSameText,
  kakouneToSelection,
  lineChangesToSpecs,
  selectionToKakoune,
  toCoord,
  wholeCharacters,
  type TextChange,
} from "./sync.js";
import { KakouneUI, type KakouneStatus } from "./ui.js";

export {
  KakouneEngine,
  type EngineOptions,
  type KakouneHostCommand,
  type KakouneSelections,
  type KakouneShell,
} from "kakoune-wasm";
export type { KakouneStatus } from "./ui.js";

/** Undo and redo of the host; return false when there was nothing to undo or redo. */
export interface KakouneHistory {
  undo: (view: EditorView) => boolean | void;
  redo: (view: EditorView) => boolean | void;
}

export interface KakouneWasmOptions {
  /**
   * A loaded engine (`await KakouneEngine.load()`); one engine can serve many
   * editors.
   *
   * To change options later, put `kakouneWasm({ ... })` in a `Compartment` and
   * reconfigure that. It applies to all but `engine`, `bufferName` and where the
   * status line is (`statusParent`, and whether there is a `renderStatus`): for
   * those, reconfigure to `[]` first, which starts Kakoune anew.
   */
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
  /**
   * What `u` and `U` do, e.g. `{ undo, redo }` of `@codemirror/commands`, or
   * those of a collaborative editor. The default is Kakoune's own undo tree,
   * which also holds the edits made outside Kakoune: `u` would undo those of
   * other people.
   *
   * With CodeMirror's history, each normal mode command and each insertion is
   * an undo step. For an insertion with cursor movements in it that takes
   * {@link joinKakouneInsertion}:
   * `history({ joinToEvent: joinKakouneInsertion })`.
   *
   * The keys `u`, `U`, `<c-k>` and `<c-j>` then always undo and redo, also when
   * a kakrc maps them to something else.
   */
  history?: KakouneHistory;
  /**
   * Handles `:w`, `:q`, `:e`, `:b` and the like, which never do anything by
   * themselves: the editor always shows the same document. Return true for a
   * command that you have done. For anything else an error is shown, as for all
   * of them without `onCommand`, so that no command is ignored in silence.
   * It may return a promise: `:wq` only calls it with "quit" once "write" is done.
   */
  onCommand?: (command: KakouneHostCommand, view: EditorView) => boolean | PromiseLike<boolean>;
  /**
   * The editor is without Kakoune because of an error: it could not be started
   * for it, or it failed, which goes for all editors of the engine. By then the
   * editor is a plain CodeMirror one; put something else in place of
   * `kakouneWasm()`, or the same with a new engine. Without this,
   * `EditorView.exceptionSink` gets the error.
   */
  onError?: (error: unknown, view: EditorView) => void;
  /**
   * Draw Kakoune's selections and cursors. Set it to false to draw them
   * yourself, from CodeMirror's selection (`drawSelection()`, which has a caret
   * in insert mode) or from {@link kakouneSelectionsField}. Default true.
   */
  drawSelection?: boolean;
  /**
   * Report a selection of one character as an empty selection, before that
   * character, in `view.state.selection`. In normal mode Kakoune always selects
   * at least one, which a command of your app would act on: make it bold, or
   * replace it with what is pasted. Default false.
   */
  caretInNormalMode?: boolean;
  /**
   * Set Kakoune's `indentwidth` and `tabstop` in this editor from CodeMirror's
   * `indentUnit` and `tabSize`, and follow them, whatever a kakrc sets. Default
   * false: Kakoune's own options apply.
   */
  syncIndent?: boolean;
  /**
   * Called for each key press before Kakoune gets it, in prompts too. Return
   * true if you have handled it, e.g. for Enter or a Ctrl shortcut of your app;
   * Kakoune and other key handlers then don't see it. Kakoune takes most keys
   * before your own key bindings and those of other extensions get them; to let
   * them have one, return `runScopeHandlers(view, event, "editor")` for it.
   *
   * Return "skip" to leave a key alone, e.g. Ctrl-C, V or T on Windows and Linux:
   * it goes on to the other key handlers and then the browser. What the browser
   * types for it still gets to Kakoune.
   */
  onKey?: (event: KeyboardEvent, view: EditorView) => boolean | void | "skip";
  /** Receives every UI message (draw_status, menu_show, info_show...). */
  onUIMessage?: (message: KakouneUIMessage, view: EditorView) => void;
  /** Called when Kakoune's input mode changes ("normal", "insert", "prompt"...). */
  onModeChange?: (mode: string, view: EditorView) => void;
  /** Called when Kakoune's selections change (see also {@link kakouneSelectionsField}). */
  onSelectionChange?: (selections: KakouneSelections, view: EditorView) => void;
}

/** Marks transactions that mirror Kakoune's state, so they are not sent back. */
export const kakouneSync = Annotation.define<boolean>();

/**
 * For CodeMirror's `history({ joinToEvent: joinKakouneInsertion })`: makes an
 * insertion one undo step even if the cursor was moved in between. CodeMirror
 * otherwise starts a new step when a change does not touch the one before it.
 * Edits that are not Kakoune's are joined as by default.
 */
export function joinKakouneInsertion(tr: Transaction, isAdjacent: boolean): boolean {
  return isAdjacent || tr.annotation(kakouneSync) === true || tr.annotation(composedText) === true;
}

/** Marks text of an input method, which comes through CodeMirror, as a part of the insertion. */
const composedText = Annotation.define<boolean>();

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
    // No value while idle: `false` would override a `readOnly` of the host.
    EditorState.readOnly.computeN([field], (state) => (state.field(field) ? [true] : [])),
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

interface DrawnSelections {
  ranges: Array<[from: number, to: number]>;
  /** Position of each selection's cursor character (Kakoune selections are inclusive). */
  cursors: number[];
  anchors: number[];
  main: number;
}

/**
 * `side` says where a cursor goes when text is inserted right before its
 * character: with that (1), or before the text (-1).
 */
function mapDrawn(value: DrawnSelections, changes: ChangeDesc, side: number, endSide = -1): DrawnSelections {
  // Past the end if a filter dropped the change that they are for, but not the effect.
  const map = (pos: number, assoc: number) => changes.mapPos(Math.min(pos, changes.length), assoc);
  return {
    ranges: value.ranges.map(([from, to]) => [map(from, 1), map(to, endSide)]),
    cursors: value.cursors.map((p) => map(p, side)),
    anchors: value.anchors.map((p, i) => map(p, p === value.cursors[i] ? side : 1)),
    main: value.main,
  };
}

/** Kakoune's selections after a change of its own; `map` is for what a filter of the host's adds to that. */
const setDrawn: StateEffectType<DrawnSelections & { insert: boolean }> = StateEffect.define({
  map: (value, changes) => ({ ...mapDrawn(value, changes, value.insert ? -1 : 1), insert: value.insert }),
});

/**
 * Kakoune's current input mode for this editor; empty after an error, when the
 * editor is without Kakoune (see `onError`).
 */
export const kakouneModeField: StateField<string> = StateField.define<string>({
  create: () => "normal",
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setMode)) value = e.value;
    return value;
  },
});

/** The next change of an insertion begins an undo step. */
const endStep: StateEffectType<null> = StateEffect.define<null>();

/** The time of the first change of the current insertion (since `<c-u>`); null if there is none yet. */
const insertionField = StateField.define<number | null>({
  create: () => null,
  update(value, tr) {
    let mode = tr.startState.field(kakouneModeField, false);
    for (const e of tr.effects) if (e.is(setMode)) mode = e.value;
    if (mode !== "insert" || tr.effects.some((e) => e.is(endStep))) return null;
    const isPart = tr.docChanged && (tr.annotation(kakouneSync) || tr.annotation(composedText));
    return value ?? (isPart ? tr.annotation(Transaction.time)! : null);
  },
});

// With the host's history, composed text is a part of the undo step of the
// insertion, like the changes that come from Kakoune (see `onEvent`).
const joinComposition = EditorState.transactionFilter.of((tr) => {
  const { startState } = tr;
  if (!tr.docChanged || tr.annotation(kakouneSync) || !(tr.isUserEvent("input.type") || isComposedInput(tr))) return tr;
  if (startState.field(kakouneModeField) !== "insert" || !startState.facet(optionsFacet).history) return tr;
  const inserted = startState.field(insertionField);
  // First, since the first time counts.
  return [{ annotations: [composedText.of(true), inserted === null ? isolateHistory.of("before") : Transaction.time.of(inserted)] }, tr];
});

// An input method composes into the document whatever the mode. Only insert
// mode takes text; anywhere else it would replace the selection. (A prompt has
// its own field, see `PromptInput`.)
const refuseComposition = EditorState.transactionFilter.of((tr) =>
  isComposedInput(tr) && !["insert", ""].includes(tr.startState.field(kakouneModeField)) ? [] : tr);

/** Kakoune's selections, as offsets that follow the document's changes. */
const drawnField = StateField.define<DrawnSelections>({
  create: () => ({ ranges: [], cursors: [0], anchors: [0], main: 0 }),
  update(value, tr) {
    for (const e of tr.effects) {
      if (!e.is(setDrawn)) continue;
      // They are for the text as Kakoune has it. If a filter dropped a part of
      // it, Kakoune sends others soon, but until then these must be valid too.
      const clamp = (pos: number) => Math.min(pos, tr.newDoc.length);
      return {
        ranges: e.value.ranges.map(([from, to]) => [clamp(from), clamp(to)]),
        cursors: e.value.cursors.map(clamp),
        anchors: e.value.anchors.map(clamp),
        main: e.value.main,
      };
    }
    if (!tr.docChanged) return value;
    // What someone else inserts at the caret goes after it, as in CodeMirror,
    // so that it does not end up in the middle of a word being typed. But what
    // an input method composes there is the user's own, and a mark that ends
    // there has to grow with it: moving the text out would end the composition.
    const insert = tr.startState.field(kakouneModeField) === "insert";
    const composed = insert && tr.isUserEvent("input.type");
    return mapDrawn(value, tr.changes, insert && !composed ? -1 : 1, composed ? 1 : -1);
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

const kakouneDecorations = EditorView.decorations.compute([drawnField, kakouneModeField, "selection"], (state) => {
  const decos: Range<Decoration>[] = [];
  const { ranges, cursors, main } = state.field(drawnField);
  // Mapping a range across a deleted region can invert it until Kakoune sends
  // the real selections.
  for (const [from, to] of ranges) if (from < to) decos.push(selectionMark.range(from, to));
  const doc = state.doc;
  const selected = state.selection.ranges;
  const insert = state.field(kakouneModeField) === "insert" && selected.length === cursors.length;
  cursors.forEach((pos, i) => {
    // The caret of a selection of the host's is where CodeMirror has it, not
    // before the last character, as the one that Kakoune has of it.
    pos = Math.min(insert && !selected[i].empty ? selected[i].head : pos, doc.length);
    const next = charAfter(doc, pos);
    const onNewline = pos === doc.length || doc.sliceString(pos, next) === "\n";
    if (onNewline) decos.push(Decoration.widget({ widget: new EolCursor(i === main), side: 1 }).range(pos));
    else decos.push((i === main ? mainCursorMark : cursorMark).range(pos, next));
  });
  return Decoration.set(decos, true);
});

const uis = new WeakMap<EditorView, KakouneUI>();
/** For a status line that is added later. */
const lastStatus = new WeakMap<EditorView, KakouneUIMessage>();

function editsOf(changes: ChangeSet): TextChange[] {
  const edits: TextChange[] = [];
  changes.iterChanges((from, to, _fromB, _toB, insert) => edits.push({ from, to, insert: insert.toString() }));
  return edits;
}

const kakounePlugin = ViewPlugin.fromClass(
  class {
    session: KakouneSession | null = null;
    /** What Kakoune's buffer holds, and how often that has changed. */
    private buffer: Text;
    private revision = 0;
    private readOnly = false;
    /** A mirrored transaction is being dispatched. */
    private mirroring = false;
    /** The document's selection was changed by someone else during that. */
    private moved = false;
    /**
     * For events that came before an edit of the document and get here after it:
     * their changes to `buffer` and the text that they lead to in Kakoune, and
     * what the edit changes in that. See `undelivered`.
     */
    private readonly rebased = new WeakMap<KakouneSessionEvent, { changes: ChangeSet; text: Text; then: ChangeSet | null }>();
    /** The document's selection was set by someone else, and Kakoune has yet to confirm it. */
    private selected = false;
    /** That selection was already deleted in Kakoune, which has yet to report it. */
    private taken = false;
    private hasHistory = false;
    /** When a composition was last refused. */
    private refusedAt = 0;
    /** Kakoune gets keys that are not the user's. */
    private leaving = false;
    /** Selections that came while an input method composes. */
    private held: KakouneSessionEvent | null = null;
    private indent = "";
    private destroyed = false;
    private readonly promptInput: PromptInput;
    private size = { rows: 0, cols: 0 };
    private readonly unsubscribe: () => void;

    constructor(readonly view: EditorView) {
      const { engine } = this.options;
      // Deferred: the listener can fire from inside an update of another editor.
      const report = (busy: boolean) => queueMicrotask(() => {
        if (view.state.field(kakouneShellBusyField) !== busy) view.dispatch({ effects: setShellBusy.of(busy) });
      });
      view.dom.addEventListener("keydown", this.keepKey, true);
      view.contentDOM.addEventListener("compositionend", this.composed);
      this.unsubscribe = engine.onShellBusy(report);
      if (engine.shellBusy) report(true);
      this.buffer = view.state.doc;
      this.promptInput = new PromptInput(view, {
        keydown: (event) => handleKeydown(event, view),
        shortcut: (event) => runScopeHandlers(view, event, "editor"),
        beforeinput: (event) => void handleBeforeInput(event, view),
        paste: (event) => void handlePaste(event, view),
        text: (text) => void this.session?.keys(charKeys(text)),
        anchor: () => uis.get(view)?.promptEnd,
      });
      this.open();
    }

    /** The options now: callbacks may have been replaced by a reconfiguration. */
    private get options(): KakouneWasmOptions {
      return this.view.state.facet(optionsFacet);
    }

    private open() {
      const { view } = this;
      const { engine, bufferName, history } = this.options;
      this.setBuffer(view.state.doc);
      this.readOnly = false;
      this.hasHistory = !!history;
      this.session = engine.open({
        text: this.buffer.toString(),
        name: bufferName,
        rows: this.size.rows || 24,
        cols: this.size.cols || 80,
        onEvent: (e) => this.onEvent(e),
        onCommand: (command) => this.options.onCommand?.(command, view) ?? false,
        onUndo: history && this.onUndo,
        onError: (error) => this.failed(error),
      });
      this.indent = "";
      this.updateReadOnly(view.state);
      this.updateIndent(view.state);
      this.measure();
    }

    /** Kakoune is gone: leaves a plain editor. */
    private failed(error: unknown) {
      this.session = null;
      if (this.destroyed) return;
      const { view, options: { onError } } = this;
      this.promptInput.setMode("");
      uis.get(view)?.clear();
      lastStatus.delete(view);
      view.dispatch({
        effects: [setMode.of(""), setDrawn.of({ ranges: [], cursors: [], anchors: [], main: 0, insert: false })],
        annotations: kakouneSync.of(true),
        filter: false,
      });
      if (onError) onError(error, view);
      else logException(view.state, error, "Kakoune");
    }

    private setBuffer(text: Text) {
      if (text !== this.buffer) this.revision++;
      this.buffer = text;
    }

    private readonly onUndo = (kind: "undo" | "redo") => this.options.history?.[kind](this.view);

    private updateHistory(state: EditorState) {
      const hasHistory = !!state.facet(optionsFacet).history;
      if (hasHistory !== this.hasHistory) this.session?.setOnUndo(hasHistory ? this.onUndo : undefined);
      this.hasHistory = hasHistory;
    }

    /** Runs a command that is not the user's and does not touch the text. */
    private configure(command: string) {
      void this.session?.exec(command, { immediate: true });
    }

    /** Kakoune's own `readonly` lets motions work and explains why an edit does not. */
    private updateReadOnly(state: EditorState) {
      // While a shell command runs, the editor is read-only for that reason only.
      if (state.field(kakouneShellBusyField) || state.readOnly === this.readOnly) return;
      this.readOnly = state.readOnly;
      this.setBufferReadOnly(this.readOnly);
      if (state.field(kakouneModeField) === "insert") this.leaveReadOnlyInsert();
    }

    private setBufferReadOnly(readOnly: boolean) {
      this.configure(`set-option buffer readonly ${readOnly}`);
    }

    /** Kakoune does not enter insert mode in a read-only buffer, but would stay in it. */
    private leaveReadOnlyInsert() {
      if (!this.readOnly || !this.session) return;
      this.leaving = true;
      void this.session.keys("<esc>").finally(() => (this.leaving = false));
    }

    private updateIndent(state: EditorState) {
      const unit = state.facet(indentUnit);
      // 0 is a tab character.
      const indent = !state.facet(optionsFacet).syncIndent ? ""
        : `set-option buffer indentwidth ${unit.startsWith("\t") ? 0 : unit.length}; set-option buffer tabstop ${state.tabSize}`;
      if (indent !== this.indent) this.configure(indent || "unset-option buffer indentwidth; unset-option buffer tabstop");
      this.indent = indent;
    }

    /**
     * What Kakoune has sent that has yet to get here, while another editor of the
     * engine gets its events. Each one's changes apply to `buffer` after those of
     * the one before it.
     */
    private undelivered(buffer: Text) {
      const events = this.session?.pendingEvents.filter((e) => e.changes || e.selections || e.mode) ?? [];
      return events.map((e) => {
        let entry = this.rebased.get(e);
        if (!entry) {
          const changes = ChangeSet.of(e.changes ? lineChangesToSpecs(buffer, e.changes, e.selections) : [], buffer.length, "\n");
          entry = { changes, text: changes.apply(buffer), then: null };
          this.rebased.set(e, entry);
        }
        buffer = entry.changes.apply(buffer);
        return entry;
      });
    }

    /** What Kakoune has changed in `buffer` that has yet to get here. */
    private ahead(buffer: Text): ChangeSet {
      return this.undelivered(buffer).reduce((all, { changes }) => all.compose(changes), ChangeSet.empty(buffer.length));
    }

    /** Make edits of the document, in `doc`'s positions, in Kakoune's buffer too. */
    private replace(doc: Text, edits: TextChange[]) {
      const undelivered = this.undelivered(doc);
      if (undelivered.length) {
        // Kakoune's text is ahead: rebase the edits over its changes, and these
        // over the edits, for when they get here.
        let changes = ChangeSet.of(edits, doc.length, "\n");
        for (const entry of undelivered) {
          const after = changes.map(entry.changes);
          doc = entry.changes.apply(doc);
          entry.changes = entry.changes.map(changes, true);
          entry.then = entry.then?.compose(after) ?? after;
          changes = after;
        }
        edits = editsOf(changes);
      }
      // `readonly` stops these too, but they are already in the document.
      if (this.readOnly) this.setBufferReadOnly(false);
      // Last to first, so that each position is still valid in Kakoune's buffer.
      for (const { from, to, insert } of edits.map((edit) => wholeCharacters(doc, edit)).reverse())
        void this.session?.replace(...toCoord(doc, from), ...toCoord(doc, to), insert);
      if (this.readOnly) this.setBufferReadOnly(true);
    }

    private select(state: EditorState) {
      const ahead = this.ahead(state.doc);
      const selection = state.selection.map(ahead);
      void this.session?.select(selectionToKakoune(ahead.apply(state.doc), selection), selection.mainIndex);
    }

    /** Send Kakoune's own selections back, as the document's changes have moved them. */
    private selectDrawn(state: EditorState) {
      const { anchors, cursors, main } = state.field(drawnField);
      const ahead = this.ahead(state.doc);
      const doc = ahead.apply(state.doc);
      void this.session?.select(
        anchors.map((anchor, i) => [...toCoord(doc, ahead.mapPos(anchor)), ...toCoord(doc, ahead.mapPos(cursors[i]))]),
        main,
      );
    }

    /**
     * What to send before a key that types or deletes, or before pasted text:
     * in insert mode, it takes the place of a selection of the host's. Kakoune's
     * are carets there, so it is one if none is empty.
     */
    takeSelection(): string {
      const { state } = this.view;
      if (this.taken || state.field(kakouneModeField) !== "insert" || state.selection.ranges.some((range) => range.empty)) return "";
      // Once: a hook that runs a shell command can keep Kakoune from reporting it
      // until after the next keys.
      this.taken = true;
      return "<a-;><a-d>";
    }

    /** `<c-u>` in insert mode begins a new undo step, with the host's history too. */
    splitInsertion() {
      const { view } = this;
      if (!this.hasHistory || view.state.field(kakouneModeField) !== "insert") return;
      // After the changes of the keys before it.
      void this.session?.exec("nop").then(() => {
        if (!this.destroyed) view.dispatch({ effects: endStep.of(null), annotations: [kakouneSync.of(true), isolateHistory.of("full")] });
      });
    }

    /** Called when a composition ends. */
    private readonly composed = () => void setTimeout(() => {
      if (this.held && this.session) this.onEvent(this.held);
    });

    /** Called when a composition was undone, since the mode takes no text. */
    refusedComposition() {
      this.refusedAt = Date.now();
      // The document's text was put back, which ends the composition without the
      // event that CodeMirror waits for.
      this.view.contentDOM.dispatchEvent(new CompositionEvent("compositionend"));
    }

    /**
     * In Safari, CodeMirror ignores a key that comes right after a composition,
     * since it can be the one that ended it. That one has the key code 229; any
     * other after a refused composition is a key of its own. CodeMirror does not
     * ignore a `synthetic` event.
     */
    private readonly keepKey = (event: KeyboardEvent & { synthetic?: boolean }) => {
      if (Date.now() - this.refusedAt < 200 && !event.isComposing && event.keyCode !== 229) event.synthetic = true;
    };

    /** Give Kakoune the document's text if it has another; returns whether it had. */
    async repair(): Promise<boolean> {
      const { view } = this;
      for (;;) {
        const { session } = this;
        if (!session) return false;
        const { state: { doc } } = view;
        const { revision } = this;
        let text: string;
        try {
          text = await session.text();
        } catch (e) {
          if (session !== this.session || session.isClosed) return false; // the editor or its session is gone
          throw e;
        }
        if (session !== this.session) return false;
        // The text is older than what changed meanwhile, also if that was undone.
        if (doc !== view.state.doc || revision !== this.revision || session.pendingEvents.length) continue;
        if (isSameText(text, doc.toString())) return false;
        this.setBuffer(Text.of(text.split("\n")));
        this.correctBuffer(view.state);
        this.select(view.state);
        return true;
      }
    }

    /** Correct Kakoune's buffer if it differs from the document; returns whether it did. */
    private correctBuffer(state: EditorState): boolean {
      const { buffer } = this;
      this.setBuffer(state.doc);
      if (buffer.eq(state.doc)) return false;
      this.replace(buffer, [diffTexts(buffer, state.doc)]);
      return true;
    }

    private onEvent(e: KakouneSessionEvent) {
      const view = this.view;
      const { options } = this;
      if (e.ui) {
        uis.get(view)?.handle(e.ui);
        if (e.ui.method === "draw_status") lastStatus.set(view, e.ui);
        options.onUIMessage?.(e.ui, view);
        return;
      }
      if (e.exit !== undefined) {
        // Kakoune's client quit, or its buffer was deleted: go on with a fresh
        // one, from the document. (It was destroyed if that is the host's `:q`.)
        this.session = null;
        queueMicrotask(() => {
          if (this.destroyed) return;
          this.open();
          this.select(view.state);
        });
        return;
      }

      const annotations: Annotation<unknown>[] = [kakouneSync.of(true)];
      const effects: StateEffect<unknown>[] = [];
      const spec: TransactionSpec = { annotations, effects };
      const { state } = view;
      const insert = (e.mode ?? state.field(kakouneModeField)) === "insert";
      const rebased = this.rebased.get(e);
      if (this.held) {
        e = { ...this.held, ...e };
        this.held = null;
      }
      if (insert && view.compositionStarted && e.selections && !e.changes && !e.mode) {
        // Moving the carets now would break off the composition where there are several.
        this.held = e;
        return;
      }
      // What the document has that Kakoune did not have when it sent this.
      let ahead = rebased?.then ?? null;
      if (e.changes) {
        // "\n": to Kakoune, a "\r" is a character like any other.
        const changes = rebased?.changes ??
          ChangeSet.of(lineChangesToSpecs(this.buffer, e.changes, e.selections), this.buffer.length, "\n");
        this.setBuffer(changes.apply(this.buffer));
        // In the document it is a line break, unless the host says otherwise.
        const lineBreaks = state.facet(EditorState.lineSeparator) !== "\n" ? convertLineBreaks(changes) : null;
        if (lineBreaks) ahead = ahead?.compose(lineBreaks) ?? lineBreaks;
        spec.changes = lineBreaks ? changes.compose(lineBreaks) : changes;
      }
      if (options.history) {
        // One undo step per command. An insertion is one from its first change
        // to the end of insert mode.
        const inserted = state.field(insertionField);
        if (inserted !== null && !insert) annotations.push(isolateHistory.of("after"));
        else if (e.changes && inserted === null) annotations.push(isolateHistory.of(insert ? "before" : "full"));
        // A pause must not split it, nor the record of a cursor movement.
        if (inserted !== null && e.changes) annotations.push(Transaction.time.of(inserted));
        if (inserted !== null && insert && !e.changes) annotations.push(Transaction.addToHistory.of(false));
      }
      if (e.selections || e.mode) {
        const selections = e.selections ?? state.field(kakouneSelectionsField);
        const { selection, ranges, cursors, anchors, mainIndex } = kakouneToSelection(rebased?.text ?? this.buffer, selections, {
          insert, caret: options.caretInNormalMode, then: ahead,
        });
        // Kakoune confirms text selected with the mouse or by the host in insert
        // mode: keep it. (With `mode`, it may be what was selected before that.)
        // Of one character that the host selected, `caretInNormalMode` would leave a caret.
        const confirmed = (insert ? this.selected || !e.mode : this.selected && options.caretInNormalMode) && !e.changes &&
          String(selectionToKakoune(state.doc, state.selection)) === String(selections.ranges);
        if (!confirmed) {
          spec.selection = selection;
          this.taken = false;
        }
        effects.push(setDrawn.of({ ranges, cursors, anchors, main: mainIndex, insert }), setSelections.of(selections));
        spec.scrollIntoView = !!e.selections && !!e.input && !this.leaving;
        this.selected = false;
      }
      if (e.mode) effects.push(setMode.of(e.mode));
      this.mirroring = true;
      this.moved = false;
      this.dispatch(spec);
      // It was not applied: a filter threw an error. (Changes are corrected below.)
      if (view.state === state && !e.changes) this.dispatch({ ...spec, filter: false });
      // Whatever became of it, Kakoune is in that mode.
      if (e.mode && view.state.field(kakouneModeField) !== e.mode)
        this.dispatch({ effects: setMode.of(e.mode), annotations: kakouneSync.of(true), filter: false });
      this.mirroring = false;
      this.updateReadOnly(view.state);
      const corrected = this.correctBuffer(view.state);
      if (this.moved) this.select(view.state);
      // CodeMirror leaves a caret before what a listener inserts there; Kakoune's
      // cursor stays on its character.
      else if (corrected && options.caretInNormalMode && !insert) this.selectDrawn(view.state);
      else if (corrected) this.select(view.state);
      if (e.mode) this.promptInput.setMode(e.mode);
      if (e.mode === "insert") this.leaveReadOnlyInsert();
      // After dispatch, so callbacks see the updated state.
      if (e.selections) options.onSelectionChange?.(e.selections, view);
      if (e.mode) options.onModeChange?.(e.mode, view);
    }

    /** An error in the host's filters or listeners must not leave Kakoune ahead of the document. */
    private dispatch(spec: TransactionSpec) {
      try {
        this.view.dispatch(spec);
      } catch (e) {
        logException(this.view.state, e, "an extension, about a change of Kakoune's");
      }
    }

    update(update: ViewUpdate) {
      if (update.geometryChanged) this.measure();
      if (this.mirroring) {
        // What became of a mirrored change is checked once its dispatch is done.
        this.moved ||= update.transactions.some((tr) => tr.selection && !tr.annotation(kakouneSync));
        return;
      }
      if (!this.session) return;

      this.updateReadOnly(update.state);
      this.updateIndent(update.state);
      this.updateHistory(update.state);
      let selectionChanged = false;
      let atCaret = false;
      for (const tr of update.transactions) {
        if (tr.annotation(kakouneSync)) continue;
        if (tr.docChanged && this.buffer.eq(tr.startState.doc)) {
          this.replace(tr.startState.doc, editsOf(tr.changes));
          this.setBuffer(tr.newDoc);
          // Kakoune's caret goes after what was inserted there.
          atCaret ||= tr.startState.field(kakouneModeField) === "insert" &&
            tr.startState.field(drawnField).cursors.some((pos) => tr.changes.mapPos(pos, -1) !== tr.changes.mapPos(pos, 1));
        }
        if (tr.selection) selectionChanged = true;
      }
      if (selectionChanged) this.taken = false;
      const { selection } = update.state;
      if (this.correctBuffer(update.state) || selectionChanged || (atCaret && !selection.ranges.some((range) => range.empty))) {
        this.select(update.state);
        // Kakoune only reports selections that are new to it.
        this.selected = selection !== update.startState.selection &&
          (update.state.field(kakouneModeField) === "insert" ||
            String(selectionToKakoune(update.state.doc, selection)) !== String(update.state.field(kakouneSelectionsField).ranges));
      } else if (atCaret) {
        this.selectDrawn(update.state);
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
      this.destroyed = true;
      this.unsubscribe();
      this.view.dom.removeEventListener("keydown", this.keepKey, true);
      this.view.contentDOM.removeEventListener("compositionend", this.composed);
      this.promptInput.destroy();
      this.session?.close();
      this.session = null;
    }
  },
);

/** The Kakoune session behind an editor, e.g. to run commands: `kakouneSession(view)?.exec("echo hi")`. */
export function kakouneSession(view: EditorView): KakouneSession | null {
  return view.plugin(kakounePlugin)?.session ?? null;
}

/**
 * Gives Kakoune the document's text if it has another one, which should never
 * be so. Resolves to whether it was, for you to log. This reads the whole text,
 * so call it now and then, e.g. when the editor is idle.
 *
 * An editor without Kakoune, or destroyed meanwhile, has nothing to repair. Nor
 * does it count if a character is U+FFFD in Kakoune because the text has too
 * many different ones that Kakoune can't hold.
 */
export function repairKakouneText(view: EditorView): Promise<boolean> {
  return view.plugin(kakounePlugin)?.repair() ?? Promise.resolve(false);
}

function sessionFor(view: EditorView) {
  const session = kakouneSession(view);
  return session && !session.isClosed ? session : null;
}

function handleKeydown(event: KeyboardEvent, view: EditorView): boolean {
  const session = sessionFor(view);
  // On macOS, Option+i, u, n, e and ` begin an accented character. They are
  // Kakoune's Alt keys where it takes no text.
  const mode = view.state.field(kakouneModeField);
  const text = ["insert", "prompt"].includes(mode) || (mode.startsWith("next-key") && event.key !== "Dead");
  const isAltKey = !text && event.key === "Dead" && event.altKey;
  if (event.key === "Dead") deadKeyed.add(view);
  else if (!event.isComposing && event.keyCode !== 229) deadKeyed.delete(view);
  // Let IME composition reach the text field; its result is handled there.
  if (!session || event.isComposing || (event.keyCode === 229 && !isAltKey)) return false;
  composedOutsideInsert.delete(view);
  const answer = view.state.facet(optionsFacet).onKey?.(event, view);
  if (answer === "skip") return false;
  if (answer) {
    event.preventDefault();
    return true;
  }
  const key = keyFromEvent(event, { text }) ?? (isTextKey(event) ? charKey(event.key) : undefined);
  if (key === undefined) return false;
  event.preventDefault();
  typeKeys(view, session, key);
  return true;
}

/** Keys that delete the text selected in insert mode, and do no more. */
const DELETING = ["<backspace>", "<s-backspace>", "<del>", "<c-h>"];

/** Text, as a key string. */
const charKeys = (text: string) => [...text].map(charKey).join("");

/** `keys` is one key, or typed text. */
function typeKeys(view: EditorView, session: KakouneSession, keys: string) {
  const deletes = DELETING.includes(keys);
  if (deletes || !keys.startsWith("<") || ["<lt>", "<ret>", "<tab>"].some((key) => keys.startsWith(key))) {
    const taken = view.plugin(kakounePlugin)?.takeSelection();
    if (taken) keys = deletes ? taken : taken + keys;
  }
  void session.keys(keys);
  if (keys === "<c-u>") view.plugin(kakounePlugin)?.splitInsertion();
}

function handleBeforeInput(event: InputEvent, view: EditorView): boolean {
  // Virtual keyboards often skip keydown and only report text input.
  const session = sessionFor(view);
  if (!session || event.isComposing) return false;
  if (composedOutsideInsert.has(view) && view.state.field(kakouneModeField) === "normal") {
    // What an input method commits after all: text, not normal mode commands.
    // The next one is typed again; a virtual keyboard has no key press before it.
    if (event.inputType === "insertText") {
      composedOutsideInsert.delete(view);
      // A dead key and Space type a character such as "~" or a backquote, which is a command.
      if (deadKeyed.has(view) && /^[!-~]$/.test(event.data ?? "")) typeKeys(view, session, charKeys(event.data!));
    }
    refuseInput(view);
  } else if (event.inputType === "insertText" && event.data) {
    typeKeys(view, session, charKeys(event.data));
  } else if (event.inputType === "deleteContentBackward") {
    typeKeys(view, session, "<backspace>");
  } else if (event.inputType === "insertParagraph" || event.inputType === "insertLineBreak") {
    typeKeys(view, session, "<ret>");
  } else {
    return false;
  }
  event.preventDefault();
  return true;
}

/** Editors whose last key began an accented character. */
const deadKeyed = new WeakSet<EditorView>();

/** Editors whose last input was composed outside insert mode, and refused (see `refuseComposition`). */
const composedOutsideInsert = new WeakSet<EditorView>();

function handleInput(event: Event, view: EditorView): boolean {
  if (!(event as InputEvent).isComposing || !sessionFor(view) || view.state.field(kakouneModeField) === "insert") return false;
  // Without text, the composition was cancelled, and nothing will be committed.
  if ((event as InputEvent).data) composedOutsideInsert.add(view);
  else composedOutsideInsert.delete(view);
  queueMicrotask(() => view.plugin(kakounePlugin)?.refusedComposition());
  return false;
}

function handlePaste(event: ClipboardEvent, view: EditorView): boolean {
  const session = sessionFor(view);
  const text = event.clipboardData?.getData("text/plain");
  if (!session || !text) return false;
  event.preventDefault();
  const taken = view.plugin(kakounePlugin)?.takeSelection();
  if (taken) void session.keys(taken);
  // As CodeMirror does; Kakoune would keep each "\r".
  void session.paste(view.state.facet(EditorState.lineSeparator) === "\n" ? text : text.replace(/\r\n?/g, "\n"));
  return true;
}

const inputHandlers = Prec.highest(
  EditorView.domEventHandlers({ keydown: handleKeydown, beforeinput: handleBeforeInput, input: handleInput }),
);

// After those of the host, which may take files or rich text.
const pasteHandler = Prec.low(EditorView.domEventHandlers({ paste: handlePaste }));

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
  return { "data-kakoune-mode": ["insert", ""].includes(mode) ? "insert" : "select", "data-kakoune-wasm-mode": mode };
});

const kakounePanel = showPanel.of((view) => {
  const { statusParent, renderStatus } = view.state.facet(optionsFacet);
  const ui = new KakouneUI(view, {
    statusParent,
    renderStatus: renderStatus && ((status) => view.state.facet(optionsFacet).renderStatus?.(status, view)),
  });
  uis.set(view, ui);
  // Not in the middle of an update of the view.
  queueMicrotask(() => {
    const status = lastStatus.get(view);
    if (status && uis.get(view) === ui) ui.handle(status);
  });
  return ui;
});

const drawnClass = EditorView.editorAttributes.compute([kakouneModeField], (state): Record<string, string> =>
  state.field(kakouneModeField) ? { class: "cm-kakoune-drawn" } : {});
const selectionTheme = EditorView.baseTheme({
  // In place of CodeMirror's selections and cursors. A base theme applies to
  // every editor of the page, hence the class.
  "&.cm-kakoune-drawn .cm-selectionLayer, &.cm-kakoune-drawn .cm-cursorLayer": { display: "none" },
  "&.cm-kakoune-drawn .cm-content": { caretColor: "transparent" },
  ".cm-kakoune-selection": { backgroundColor: "var(--kak-selection, rgba(129, 162, 190, 0.3))" },
  ".cm-kakoune-cursor": {
    backgroundColor: "var(--kak-cursor-secondary, rgba(129, 162, 190, 0.6))",
    color: "var(--kak-cursor-fg, inherit)",
  },
  ".cm-kakoune-cursor-main": { backgroundColor: "var(--kak-cursor, rgba(197, 200, 198, 0.75))" },
  ".cm-kakoune-eol-cursor": { display: "inline-block", width: "1ch" },
  "&[data-kakoune-mode='insert'] .cm-kakoune-cursor": {
    backgroundColor: "transparent",
    boxShadow: "inset 2px 0 0 var(--kak-insert-cursor, currentColor)",
  },
});

const kakouneTheme = EditorView.baseTheme({
  "&[data-kakoune-shell-busy] .cm-content": { cursor: "progress" },
  // Has the focus in prompts, and shows only what an input method composes.
  ".cm-kakoune-prompt-input": {
    position: "absolute",
    left: "0",
    bottom: "0",
    zIndex: "201",
    width: "1px",
    padding: "0",
    border: "0",
    outline: "none",
    resize: "none",
    overflow: "hidden",
    opacity: "0",
    pointerEvents: "none",
    font: "inherit",
    fontFamily: "var(--kak-font, monospace)",
    lineHeight: "var(--kak-line-height, 1.4)",
    whiteSpace: "pre",
  },
  ".cm-kakoune-prompt-composing": { opacity: "1", width: "50%", color: "inherit", background: "transparent" },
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
    compositionObserver((state) => state.field(kakouneModeField) === "insert"),
    refuseComposition,
    insertionField,
    joinComposition,
    drawnField,
    kakounePlugin,
    inputHandlers,
    pasteHandler,
    options.drawSelection === false ? [] : [drawSelection(), kakouneDecorations, drawnClass, selectionTheme],
    modeAttributes,
    kakouneTheme,
  ];
  if (options.statusLine !== false) extensions.push(kakounePanel);
  return extensions;
}
