import { type ChangeDesc, Facet, StateEffect, type StateEffectType, StateField, type EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { redo, undo } from "@codemirror/commands";
import type { KakouneHistory } from "./history.js";

/** The active editing mode in Kakoune-style modal editing. */
export type KakouneMode = "select" | "insert";

/** Whether the current selection is character-wise or line-wise. */
export type KakouneSelectionType = "char" | "line";

/** An item describing a pending key sequence for the which-key UI. */
export interface WhichKeyItem {
  /** The keys in the sequence. */
  keys: string[];
  /** Optional human-readable description of what the binding does. */
  description?: string;
}

/** A selection snapshot stored in the Kakoune jump list. */
export interface KakouneJumpSelection {
  anchor: number;
  head: number;
}

/**
 * Direction kind for the find-to-character commands.
 * - `"f"` / `"F"` — inclusive forward / extend forward
 * - `"t"` / `"T"` — exclusive forward / extend forward
 * - `"<A-f>"` / `"<A-F>"` — inclusive backward / extend backward
 * - `"<A-t>"` / `"<A-T>"` — exclusive backward / extend backward
 */
export type KakouneFindKind =
  | "f"
  | "t"
  | "F"
  | "T"
  | "<A-f>"
  | "<A-t>"
  | "<A-F>"
  | "<A-T>"
  | "<a-f>"
  | "<a-t>"
  | "<a-F>"
  | "<a-T>";

/** An action stored for repeating with `<a-.>`. */
export type KakouneLastSelect =
  | { type: "find"; kind: KakouneFindKind; key: string; count?: number }
  | { type: "object"; objectKey: string; direction: "start" | "end"; extend: boolean; inner: boolean; count?: number }
  | { type: "surroundingObject"; objectKey: string; inner: boolean; count?: number };

/** A full selection snapshot stored in the Kakoune jump list. */
export interface KakouneJumpEntry {
  ranges: KakouneJumpSelection[];
  mainIndex: number;
}

/** The internal jump list state maintained by the Kakoune extension. */
export interface KakouneJumpState {
  entries: KakouneJumpEntry[];
  currentIndex: number;
}

/** Callback invoked when the pending key sequence or which-key items change. */
export type WhichKeyCallback = (
  /** The currently pending key sequence. */
  pending: string[],
  /** Available bindings that extend the pending sequence. */
  items: WhichKeyItem[],
  /** Whether the processor is waiting for a single character argument. */
  isWaitingForChar: boolean
) => void;

/** The internal state maintained by the Kakoune extension for each editor. */
export interface KakouneState {
  /** Current editing mode. */
  mode: KakouneMode;
  /** The yank/paste register. */
  register: string;
  /** Per-selection register contents, when the register came from multiple selections. */
  registerSelections: string[] | null;
  /**
   * Whether the last line command selected or yanked lines. It is not reset by
   * motions, so use {@link kakouneSelectionTypeField} for the current selection.
   */
  selectionLinewise: boolean;
  /** Whether the active register holds whole lines (some text in it ends in a line break). */
  registerLinewise: boolean;
  /** Number of times each selection should be duplicated for insertion. */
  selectionRepeatCount: number;
  /** Pending insert anchors created by replace mode after `c`. */
  replaceInsertAnchors: number[] | null;
  /** Active search prompt text, or `null` if no prompt is open. */
  searchPrompt: string | null;
  /** Snapshot of selections before opening the search prompt, or `null`. */
  searchSelection: Array<{ anchor: number; head: number }> | null;
  /** Active select regex prompt text, or `null` if no select prompt is open. */
  selectPrompt: string | null;
  /** Snapshot of selections before opening the select prompt, or `null`. */
  selectSelection: Array<{ anchor: number; head: number }> | null;
  /** Active split prompt text, or `null` if no split prompt is open. */
  splitPrompt: string | null;
  /** Snapshot of selections before opening the split prompt, or `null`. */
  splitSelection: Array<{ anchor: number; head: number }> | null;
  /** Active prompt for pipe commands (| or <a-|>), or `null`. */
  pipePrompt: { text: string; mode: "pipe" | "pipe-to"; register?: string } | null;
  /** Last command error message, or `null` if none. */
  commandError: string | null;
  /** Active macro recording register name, or `null` if not recording. */
  recordingMacroRegister: string | null;
  /** Keys recorded during the current macro session. */
  recordedMacroKeys: string[];
  /** Named registers map. */
  namedRegisters: Map<string, string>;
  /** Selection history for selection undo/redo (`<a-u>` / `<a-U>`). */
  selectionHistory: Array<Array<{ anchor: number; head: number }>>;
  selectionHistoryIndex: number;
  /** Last object selection or character find action for `<a-.>` repeat. */
  lastSelect: KakouneLastSelect | null;
  /** Kakoune jump list state. */
  jumpState: KakouneJumpState;
}

/** Callback when a 'goto file' (`gf` / `Gf`) action is triggered. */
export type GotoFileCallback = (filename: string, view: EditorView) => boolean | undefined;

/** Callback when a 'goto last buffer' (`ga` / `Ga` or `:b`) action is triggered. */
export type GotoBufferCallback = (bufferName: string, view: EditorView) => boolean | undefined;

/** Parameters for the pipe callback. */
export interface PipeCallbackParams {
  command: string;
  inputs: string[];
  mode: "pipe" | "pipe-to";
  register?: string;
}

/**
 * Callback when a pipe (`|` or `<a-|>`) action is executed. For `|`, it returns
 * the text for each selection. With a promise, these follow later, unless the
 * selected text is no longer the same by then; `commandError` says so, as it
 * does with the reason of a rejection.
 */
export type PipeCallback = (
  params: PipeCallbackParams,
  view: EditorView
) => string[] | undefined | Promise<string[] | undefined>;

/** Callback when a command line prompt (`:command`) is executed. */
export type ExecuteCommandCallback = (
  command: string,
  args: string[],
  raw: string,
  view: EditorView
) => boolean | undefined;

/** Options for configuring the {@link kakoune} extension. */
export interface KakouneOptions {
  /** Initial mode when the editor is created. Defaults to `"select"`. */
  initialMode?: KakouneMode;
  /**
   * What `u` and `U` do, e.g. the undo of a collaborative editor. The extension
   * then adds no `history()` of its own; with `{ undo, redo }` of
   * `@codemirror/commands`, add one yourself. Default: CodeMirror's history.
   */
  history?: KakouneHistory;
  /**
   * Draw the selections and the block cursor. Set it to false to draw them
   * yourself, e.g. with `drawSelection()`; the editor's `data-kakoune-mode`
   * attribute has the mode. Default true.
   */
  drawSelection?: boolean;
  /** Callback for displaying pending key sequences and available bindings. */
  onWhichKey?: WhichKeyCallback;
  /** Callback when `gf` (goto file) is triggered. */
  onGotoFile?: GotoFileCallback;
  /** Callback when `ga` (goto last buffer) or `:buffer` is triggered. */
  onGotoBuffer?: GotoBufferCallback;
  /**
   * Callback when `|` (pipe) or `<a-|>` (pipe-to) is executed. Without it, these
   * keys only set `commandError`.
   */
  onPipe?: PipeCallback;
  /**
   * Callback when a command line prompt (`:command`) is executed. Without it,
   * `onGotoFile` and `onGotoBuffer`, `:` only sets `commandError`.
   */
  onExecuteCommand?: ExecuteCommandCallback;
}

/**
 * Facet for registering a which-key callback. The callback receives pending
 * key sequences and available completions so you can build a discovery UI.
 */
export const kakouneWhichKeyFacet: Facet<WhichKeyCallback, WhichKeyCallback | null> = Facet.define<WhichKeyCallback, WhichKeyCallback | null>({
  combine(values) {
    return values.length > 0 ? values[values.length - 1] : null;
  }
});

/** Facet for the host's undo and redo; CodeMirror's by default. */
export const kakouneHistoryFacet: Facet<KakouneHistory, KakouneHistory> = Facet.define<KakouneHistory, KakouneHistory>({
  combine(values) {
    return values.length > 0 ? values[values.length - 1] : { undo, redo };
  }
});

/** Facet for registering a goto-file callback. */
export const kakouneGotoFileFacet: Facet<GotoFileCallback, GotoFileCallback | null> = Facet.define<GotoFileCallback, GotoFileCallback | null>({
  combine(values) {
    return values.length > 0 ? values[values.length - 1] : null;
  }
});

/** Facet for registering a goto-buffer callback. */
export const kakouneGotoBufferFacet: Facet<GotoBufferCallback, GotoBufferCallback | null> = Facet.define<GotoBufferCallback, GotoBufferCallback | null>({
  combine(values) {
    return values.length > 0 ? values[values.length - 1] : null;
  }
});

/** Facet for registering a pipe handler callback. */
export const kakounePipeFacet: Facet<PipeCallback, PipeCallback | null> = Facet.define<PipeCallback, PipeCallback | null>({
  combine(values) {
    return values.length > 0 ? values[values.length - 1] : null;
  }
});

/** Facet for registering a command execution callback. */
export const kakouneExecuteCommandFacet: Facet<ExecuteCommandCallback, ExecuteCommandCallback | null> = Facet.define<ExecuteCommandCallback, ExecuteCommandCallback | null>({
  combine(values) {
    return values.length > 0 ? values[values.length - 1] : null;
  }
});

/** Facet that sets the initial Kakoune mode when the editor state is created. */
export const kakouneInitialModeFacet: Facet<KakouneMode, KakouneMode> = Facet.define<KakouneMode, KakouneMode>({
  combine(values) {
    return values.length > 0 ? values[values.length - 1] : "select";
  }
});

type StoredRanges = Array<{ anchor: number; head: number }>;

/** Also takes a position past the end: that of an effect, if a filter dropped the change that it is for. */
function mapPos(changes: ChangeDesc, pos: number, assoc: number): number {
  return changes.mapPos(Math.min(pos, changes.length), assoc);
}

/** Maps a range like CodeMirror maps its selection: text inserted at an edge stays outside. */
function mapRange({ anchor, head }: StoredRanges[number], changes: ChangeDesc): StoredRanges[number] {
  const from = mapPos(changes, Math.min(anchor, head), anchor === head ? -1 : 1);
  // An edit over the whole range leaves its end before its start: only a cursor is left.
  const to = mapPos(changes, Math.max(anchor, head), -1);
  return to < from ? { anchor: to, head: to } : anchor <= head ? { anchor: from, head: to } : { anchor: to, head: from };
}

function mapRanges(ranges: StoredRanges, changes: ChangeDesc): StoredRanges {
  return ranges.map(range => mapRange(range, changes));
}

function mapJumpState(value: KakouneJumpState, changes: ChangeDesc): KakouneJumpState {
  return { ...value, entries: value.entries.map(entry => ({ ...entry, ranges: mapRanges(entry.ranges, changes) })) };
}

function mapAnchors(anchors: number[], changes: ChangeDesc): number[] {
  return anchors.map(pos => mapPos(changes, pos, 1));
}

// An effect holds positions in the document after the changes that it comes with. A transaction
// filter can add changes to those; `map` moves the positions with them.
const mapSnapshot = (ranges: StoredRanges | null, changes: ChangeDesc) => ranges && mapRanges(ranges, changes);

/** State effect that changes the current Kakoune mode. */
export const setKakouneModeEffect: StateEffectType<KakouneMode> = StateEffect.define<KakouneMode>();
/** State effect that updates the yank/paste register. */
export const setKakouneRegisterEffect: StateEffectType<string> = StateEffect.define<string>();
/** State effect that updates per-selection register contents. */
export const setKakouneRegisterSelectionsEffect: StateEffectType<string[] | null> = StateEffect.define<string[] | null>();
/** State effect that marks the current selection source as linewise or not. */
export const setKakouneSelectionLinewiseEffect: StateEffectType<boolean> = StateEffect.define<boolean>();
/** State effect that marks the active register as linewise or not. */
export const setKakouneRegisterLinewiseEffect: StateEffectType<boolean> = StateEffect.define<boolean>();
/** State effect that sets or clears the search prompt text. */
export const setKakouneSearchPromptEffect: StateEffectType<string | null> = StateEffect.define<string | null>();
/** State effect that sets or clears the select prompt text. */
export const setKakouneSelectPromptEffect: StateEffectType<string | null> = StateEffect.define<string | null>();
/** State effect that sets or clears the split prompt text. */
export const setKakouneSplitPromptEffect: StateEffectType<string | null> = StateEffect.define<string | null>();
/**
 * State effect that stores a snapshot of selections before opening the search
 * prompt, so they can be restored if the search is cancelled.
 */
export const setKakouneSearchSelectionEffect: StateEffectType<
  Array<{ anchor: number; head: number }> | null
> = StateEffect.define<
  Array<{ anchor: number; head: number }> | null
>({ map: mapSnapshot });
/** State effect that stores a snapshot of selections before opening the select prompt. */
export const setKakouneSelectSelectionEffect: StateEffectType<
  Array<{ anchor: number; head: number }> | null
> = StateEffect.define<
  Array<{ anchor: number; head: number }> | null
>({ map: mapSnapshot });
/** State effect that stores a snapshot of selections before opening the split prompt. */
export const setKakouneSplitSelectionEffect: StateEffectType<
  Array<{ anchor: number; head: number }> | null
> = StateEffect.define<
  Array<{ anchor: number; head: number }> | null
>({ map: mapSnapshot });

/** State effect that updates the Kakoune jump list state. */
export const setKakouneJumpStateEffect: StateEffectType<KakouneJumpState> = StateEffect.define<KakouneJumpState>({ map: mapJumpState });

/** State effect that updates the Kakoune selection repeat count. */
export const setKakouneSelectionRepeatCountEffect: StateEffectType<number> = StateEffect.define<number>();
/** State effect that stores replace-mode insert anchors after `c`. */
export const setKakouneReplaceInsertAnchorsEffect: StateEffectType<number[] | null> = StateEffect.define<number[] | null>({
  map: (anchors, changes) => anchors && mapAnchors(anchors, changes)
});
/** State effect that sets or clears the pipe prompt. */
export const setKakounePipePromptEffect: StateEffectType<{ text: string; mode: "pipe" | "pipe-to"; register?: string } | null> = StateEffect.define<{ text: string; mode: "pipe" | "pipe-to"; register?: string } | null>();
/** State effect that sets or clears the last command error. */
export const setKakouneCommandErrorEffect: StateEffectType<string | null> = StateEffect.define<string | null>();
/** State effect that sets the recording macro register or null. */
export const setKakouneRecordingMacroRegisterEffect: StateEffectType<string | null> = StateEffect.define<string | null>();
/** State effect that sets recorded macro keys. */
export const setKakouneRecordedMacroKeysEffect: StateEffectType<string[]> = StateEffect.define<string[]>();
/** State effect that sets named registers. */
export const setKakouneNamedRegistersEffect: StateEffectType<Map<string, string>> = StateEffect.define<Map<string, string>>();
/** State effect that updates selection history and index. */
export const setKakouneSelectionHistoryEffect: StateEffectType<{ history: Array<Array<{ anchor: number; head: number }>>; index: number }> = StateEffect.define<{ history: Array<Array<{ anchor: number; head: number }>>; index: number }>({
  map: ({ history, index }, changes) => ({ history: history.map(ranges => mapRanges(ranges, changes)), index })
});
/** State effect that updates the last object selection or character find action. */
export const setKakouneLastSelectEffect: StateEffectType<KakouneLastSelect | null> = StateEffect.define<KakouneLastSelect | null>();

/** State effect that sets the selection type (char-wise or line-wise). */
export const setKakouneSelectionTypeEffect: StateEffectType<KakouneSelectionType> = StateEffect.define<KakouneSelectionType>();

/**
 * State field that tracks whether the current selection is character-wise or
 * line-wise. Line commands set it with {@link setKakouneSelectionTypeEffect}.
 * Any other change of the main selection resets it to `"char"`, even when the
 * new selection happens to span full lines; choosing another of the selected
 * lines as the main one keeps `"line"`.
 */
export const kakouneSelectionTypeField: StateField<KakouneSelectionType> = StateField.define<KakouneSelectionType>({
  create() { return "char"; },
  update(value, tr) {
    let next = value;
    for (const e of tr.effects) if (e.is(setKakouneSelectionTypeEffect)) next = e.value;
    if (value === "line" && tr.selection && !tr.effects.some(e => e.is(setKakouneSelectionTypeEffect))) {
      const { main } = tr.selection;
      const isKept = tr.startState.selection.map(tr.changes).ranges.some(range => range.eq(main));
      if (!isKept) next = "char";
    }
    return next;
  }
});

/** How many entries the selection history and the jump list keep. */
export const historyLimit = 100;

/** Maps every stored position through document changes, so that restoring one stays in the document. */
function mapStoredSelections(value: KakouneState, changes: ChangeDesc): KakouneState {
  return {
    ...value,
    selectionHistory: value.selectionHistory.map(ranges => mapRanges(ranges, changes)),
    searchSelection: mapSnapshot(value.searchSelection, changes),
    selectSelection: mapSnapshot(value.selectSelection, changes),
    splitSelection: mapSnapshot(value.splitSelection, changes),
    replaceInsertAnchors: value.replaceInsertAnchors && mapAnchors(value.replaceInsertAnchors, changes),
    jumpState: mapJumpState(value.jumpState, changes)
  };
}

/** State field that holds the Kakoune editing state for an editor. */
export const kakouneStateField: StateField<KakouneState> = StateField.define<KakouneState>({
  create(state: EditorState) {
    return {
      mode: state.facet(kakouneInitialModeFacet),
      register: "",
      registerSelections: null,
      selectionLinewise: false,
      registerLinewise: false,
      selectionRepeatCount: 1,
      replaceInsertAnchors: null,
      searchPrompt: null,
      searchSelection: null,
      selectPrompt: null,
      selectSelection: null,
      splitPrompt: null,
      splitSelection: null,
      pipePrompt: null,
      commandError: null,
      recordingMacroRegister: null,
      recordedMacroKeys: [],
      namedRegisters: new Map(),
      selectionHistory: [],
      selectionHistoryIndex: 0,
      lastSelect: null,
      jumpState: { entries: [], currentIndex: 0 }
    };
  },
  update(value, transaction) {
    let next = transaction.docChanged ? mapStoredSelections(value, transaction.changes) : value;

    if (transaction.selection && !transaction.effects.some(e => e.is(setKakouneSelectionHistoryEffect))) {
      const curRanges = transaction.selection.ranges.map(r => ({ anchor: r.anchor, head: r.head }));
      const prev = next.selectionHistory[next.selectionHistoryIndex];
      const isSame = prev && prev.length === curRanges.length && prev.every((r, i) => r.anchor === curRanges[i].anchor && r.head === curRanges[i].head);
      if (!isSame) {
        const end = next.selectionHistoryIndex + 1;
        const truncated = next.selectionHistory.slice(Math.max(0, end + 1 - historyLimit), end);
        truncated.push(curRanges);
        next = {
          ...next,
          selectionHistory: truncated,
          selectionHistoryIndex: truncated.length - 1
        };
      }
    }

    for (const effect of transaction.effects) {
      if (effect.is(setKakouneModeEffect)) {
        next = { ...next, mode: effect.value };
      } else if (effect.is(setKakouneRegisterEffect)) {
        next = { ...next, register: effect.value };
      } else if (effect.is(setKakouneRegisterSelectionsEffect)) {
        next = { ...next, registerSelections: effect.value };
      } else if (effect.is(setKakouneSelectionLinewiseEffect)) {
        next = { ...next, selectionLinewise: effect.value };
      } else if (effect.is(setKakouneRegisterLinewiseEffect)) {
        next = { ...next, registerLinewise: effect.value };
      } else if (effect.is(setKakouneSearchPromptEffect)) {
        next = { ...next, searchPrompt: effect.value };
      } else if (effect.is(setKakouneSearchSelectionEffect)) {
        next = { ...next, searchSelection: effect.value };
      } else if (effect.is(setKakouneSelectPromptEffect)) {
        next = { ...next, selectPrompt: effect.value };
      } else if (effect.is(setKakouneSelectSelectionEffect)) {
        next = { ...next, selectSelection: effect.value };
      } else if (effect.is(setKakouneSplitPromptEffect)) {
        next = { ...next, splitPrompt: effect.value };
      } else if (effect.is(setKakouneSplitSelectionEffect)) {
        next = { ...next, splitSelection: effect.value };
      } else if (effect.is(setKakounePipePromptEffect)) {
        next = { ...next, pipePrompt: effect.value };
      } else if (effect.is(setKakouneJumpStateEffect)) {
        next = { ...next, jumpState: effect.value };
      } else if (effect.is(setKakouneSelectionRepeatCountEffect)) {
        next = { ...next, selectionRepeatCount: effect.value };
      } else if (effect.is(setKakouneReplaceInsertAnchorsEffect)) {
        next = { ...next, replaceInsertAnchors: effect.value };
      } else if (effect.is(setKakouneCommandErrorEffect)) {
        next = { ...next, commandError: effect.value };
      } else if (effect.is(setKakouneNamedRegistersEffect)) {
        next = { ...next, namedRegisters: effect.value };
      } else if (effect.is(setKakouneRecordingMacroRegisterEffect)) {
        next = { ...next, recordingMacroRegister: effect.value };
      } else if (effect.is(setKakouneRecordedMacroKeysEffect)) {
        next = { ...next, recordedMacroKeys: effect.value };
      } else if (effect.is(setKakouneSelectionHistoryEffect)) {
        next = {
          ...next,
          selectionHistory: effect.value.history,
          selectionHistoryIndex: effect.value.index
        };
      } else if (effect.is(setKakouneLastSelectEffect)) {
        next = { ...next, lastSelect: effect.value };
      }
    }

    return next;
  }
});
