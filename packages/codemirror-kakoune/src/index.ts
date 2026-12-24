import { Decoration, drawSelection, EditorView } from "@codemirror/view";
import { EditorState, StateField, type Extension, type Range } from "@codemirror/state";
import { Prec } from "@codemirror/state";
import { keymap, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { history } from "@codemirror/commands";
import { search } from "@codemirror/search";
import {
  kakouneInitialModeFacet,
  kakouneStateField,
  kakouneWhichKeyFacet,
  kakouneGotoFileFacet,
  kakouneGotoBufferFacet,
  kakounePipeFacet,
  kakouneExecuteCommandFacet,
  kakouneSelectionTypeField,
  kakouneHistoryFacet,
  setKakouneCommandErrorEffect,
  type KakouneMode,
  type KakouneOptions,
  type KakouneState
} from "./state.js";
import { compositionObserver, endRefusedComposition, isComposedInput, refuseInput } from "./composition.js";
import { KakouneKeyProcessor, normalizeKeyStroke } from "./keys.js";
import {
  buildKakouneCommands,
  handlePipePromptKey,
  handleSearchPromptKey,
  handleSelectPromptKey,
  handleSplitPromptKey,
  reportUnavailable
} from "./commands.js";

export type {
  KakouneMode,
  KakouneOptions,
  KakouneState,
  WhichKeyCallback,
  WhichKeyItem,
  KakouneFindKind,
  KakouneLastSelect,
  GotoFileCallback,
  GotoBufferCallback,
  PipeCallbackParams,
  PipeCallback,
  ExecuteCommandCallback
} from "./state.js";
export type { KakouneHistory } from "./history.js";
export {
  kakouneStateField,
  kakouneInitialModeFacet,
  setKakouneModeEffect,
  setKakouneNamedRegistersEffect,
  setKakouneSelectionHistoryEffect,
  setKakouneLastSelectEffect,
  setKakouneSearchPromptEffect,
  setKakouneSearchSelectionEffect,
  setKakouneSelectPromptEffect,
  setKakouneSelectSelectionEffect,
  setKakouneSplitPromptEffect,
  setKakouneSplitSelectionEffect,
  kakouneWhichKeyFacet,
  kakouneGotoFileFacet,
  kakouneGotoBufferFacet,
  kakounePipeFacet,
  kakouneExecuteCommandFacet,
  kakouneSelectionTypeField,
  setKakouneSelectionTypeEffect
} from "./state.js";
export { normalizeKeyStroke, normalizeCm5Key, normalizeCm5Keys, KakouneKeyProcessor } from "./keys.js";
export { Cm6Adapter, withAdapter } from "./adapter.js";
export {
  buildKakouneCommands,
  commitSearchPrompt,
  deleteSearchPromptChar,
  cancelSearchPrompt,
  handleSearchPromptKey,
  commitSelectPrompt,
  deleteSelectPromptChar,
  cancelSelectPrompt,
  handleSelectPromptKey,
  commitSplitPrompt,
  deleteSplitPromptChar,
  cancelSplitPrompt,
  handleSplitPromptKey,
  gotoFile,
  extendGotoFile,
  gotoLastBuffer,
  extendGotoLastBuffer,
  gotoBufferEnd,
  extendGotoBufferEnd,
  centerMainSelectionVertically,
  centerMainSelectionHorizontally,
  scrollMainSelectionToTop,
  scrollMainSelectionToBottom,
  scrollMainSelectionToLeft,
  scrollMainSelectionToRight,
  scrollViewportLines,
  scrollViewportColumns,
  scrollPageMoveSelections,
  kakouneCommands
} from "./commands.js";

/** Whether anything would run a `:` command. */
function hasCommandCallback(state: EditorState): boolean {
  return Boolean(state.facet(kakouneExecuteCommandFacet) || state.facet(kakouneGotoFileFacet) || state.facet(kakouneGotoBufferFacet));
}

/**
 * The key of an event, unless an input method takes it (229, also before
 * `isComposing`). In Chrome on macOS, Option with a dead key has that code too.
 */
function keyStroke(event: KeyboardEvent): string | null {
  return event.keyCode === 229 && event.key !== "Dead" ? null : normalizeKeyStroke(event);
}

/** An editor's pending keys and `:` prompt, in a field so that they survive reconfiguring the extension. */
const processorField = StateField.define<KakouneKeyProcessor>({
  create: () => new KakouneKeyProcessor(buildKakouneCommands()),
  update: processor => processor
});

/** Runs a key and reports what it leaves pending. */
function processKey(view: EditorView, key: string): boolean {
  const processor = view.state.field(processorField);
  const { mode, commandError } = view.state.field(kakouneStateField);
  if (commandError !== null) {
    view.dispatch({ effects: setKakouneCommandErrorEffect.of(null) });
  }

  const handled = processor.handle(mode, key, view);
  if (processor.isCommandPromptOpen() && !hasCommandCallback(view.state)) {
    processor.handle(mode, "<Esc>", view);
    reportUnavailable(view, ":");
  }
  view.state.facet(kakouneWhichKeyFacet)?.(
    processor.getPending(),
    processor.getPendingItems(view.state.field(kakouneStateField).mode),
    processor.isWaitingForChar()
  );
  return handled;
}

/**
 * Gives a key to the open prompt; returns whether there is one. It takes every
 * key, also one it has no use for or that finds nothing.
 */
function handlePromptKey(view: EditorView, key: string): boolean {
  const state = view.state.field(kakouneStateField);
  if (state.searchPrompt !== null) {
    handleSearchPromptKey(view, key);
  } else if (state.selectPrompt !== null) {
    handleSelectPromptKey(view, key);
  } else if (state.splitPrompt !== null) {
    handleSplitPromptKey(view, key);
  } else if (state.pipePrompt !== null) {
    handlePipePromptKey(view, key);
  } else if (view.state.field(processorField).isCommandPromptOpen()) {
    processKey(view, key);
  } else {
    return false;
  }
  return true;
}

/** Whether typed text goes into the document. */
function takesText(state: EditorState): boolean {
  const { mode, searchPrompt, selectPrompt, splitPrompt, pipePrompt } = state.field(kakouneStateField);
  return mode === "insert" && !state.field(processorField).isCommandPromptOpen() &&
    [searchPrompt, selectPrompt, splitPrompt, pipePrompt].every(prompt => prompt === null);
}

/** Runs before the host's key bindings, which would otherwise act on a prompt's keys. */
function createPromptHandler() {
  return Prec.highest(EditorView.domEventHandlers({
    keydown(event, view) {
      const key = keyStroke(event);
      if (!key || !handlePromptKey(view, key)) {
        return false;
      }
      event.preventDefault();
      event.stopPropagation();
      return true;
    }
  }));
}

function createKakouneHandler() {
  return EditorView.domEventHandlers({
    beforeinput(event, view) {
      // Block all direct text input in select mode and during any prompt
      if (!takesText(view.state)) {
        refuseInput(view);
        event.preventDefault();
        event.stopPropagation();
        return true;
      }

      return false;
    },
    input(event, view) {
      if ((event as InputEvent).isComposing && !takesText(view.state)) {
        endRefusedComposition(view);
      }
      return false;
    },
    keydown(event, view) {
      const key = keyStroke(event);
      if (!key) {
        return false;
      }

      if (key === "<Esc>") {
        return false;
      }

      const mode = view.state.field(kakouneStateField).mode;

      if (mode === "insert") {
        if (key !== "<A-;>" && !view.state.field(processorField).hasInsertMapping(key)) {
          return false;
        }
      }

      if (processKey(view, key)) {
        event.preventDefault();
        event.stopPropagation();
        return true;
      }

      if (mode !== "insert") {
        // Swallow single printable character keys and special keys like Enter/Backspace
        // to prevent text insertion or deletion in select mode.
        if (key.length === 1 || key === "<Enter>" || key === "<Backspace>") {
          event.preventDefault();
          event.stopPropagation();
          return true;
        }
      }

      return false;
    }
  });
}

const kakouneEditorAttributes = EditorView.editorAttributes.of(view => {
  const kakouneState = view.state.field(kakouneStateField, false);
  const mode = kakouneState ? kakouneState.mode : "select";
  return { "data-kakoune-mode": mode };
});

const kakouneLineCursor = ViewPlugin.fromClass(
  class {
    constructor(view: EditorView) {
      this.updateCursor(view);
    }

    update(update: ViewUpdate): void {
      const selectionTypeChanged = update.startState.field(kakouneSelectionTypeField) !==
        update.state.field(kakouneSelectionTypeField);
      if (update.selectionSet || update.docChanged || selectionTypeChanged) {
        this.updateCursor(update.view);
      }
    }

    destroy(): void {
      this.view?.dom.classList.remove("cm-line-selection");
    }

    private view?: EditorView;

    private updateCursor(view: EditorView): void {
      this.view = view;
      const isLine = view.state.field(kakouneSelectionTypeField) === "line";
      view.dom.classList.toggle("cm-line-selection", isLine);
    }
  }
);

const kakouneSelectionMark = Decoration.mark({
  class: "cm-selectionBackground cm-kakoune-selection"
});

const kakouneSelectionDecorations = EditorView.decorations.compute(
  ["selection"],
  state => {
    const decorations: Range<Decoration>[] = [];
    for (const selection of state.selection.ranges) {
      // An edit over a whole selection leaves its end before its start.
      if (selection.from < selection.to) {
        decorations.push(kakouneSelectionMark.range(selection.from, selection.to));
      }
    }
    return Decoration.set(decorations);
  }
);

const kakouneDrawnClass = EditorView.editorAttributes.of({ class: "cm-kakoune-drawn" });

// A base theme applies to every editor of the page, hence the class; `:where`
// keeps the rules as easy to override as without it.
const kakouneBaseTheme = EditorView.baseTheme({
  "&:where(.cm-kakoune-drawn)[data-kakoune-mode='select'] .cm-cursor, &:where(.cm-kakoune-drawn)[data-kakoune-mode='select'] .cm-cursor-primary, &:where(.cm-kakoune-drawn)[data-kakoune-mode='select'] .cm-cursor-secondary": {
    borderLeft: "1ch solid var(--color-accent, var(--caret-color, currentColor))",
    opacity: "0.7",
    marginLeft: "0"
  },
  "&:where(.cm-kakoune-drawn)[data-kakoune-mode='insert'] .cm-cursor, &:where(.cm-kakoune-drawn)[data-kakoune-mode='insert'] .cm-cursor-primary": {
    borderLeft: "1.5px solid var(--caret-color, currentColor)"
  },
  "&:where(.cm-kakoune-drawn) .cm-selectionLayer > .cm-selectionBackground": {
    display: "none"
  }
});

/**
 * Creates a CodeMirror extension that enables Kakoune-style modal editing.
 *
 * @param options - Configuration options for initial mode and which-key callback.
 * @returns A CodeMirror {@link Extension} array to include in your editor state.
 *
 * @example
 * ```ts
 * import { EditorView } from "@codemirror/view";
 * import { EditorState } from "@codemirror/state";
 * import { kakoune } from "codemirror-kakoune";
 *
 * const view = new EditorView({
 *   state: EditorState.create({
 *     doc: "Hello, world!",
 *     extensions: [kakoune()]
 *   })
 * });
 * ```
 */
export function kakoune(options: KakouneOptions = {}): Extension {
  const initialMode = options.initialMode ?? "select";

  const extensions: Extension[] = [
    kakouneInitialModeFacet.of(initialMode),
    kakouneStateField,
    kakouneSelectionTypeField,
    processorField,
    EditorState.allowMultipleSelections.of(true),
    options.history ? kakouneHistoryFacet.of(options.history) : history(),
    options.drawSelection === false
      ? []
      : [drawSelection(), kakouneSelectionDecorations, kakouneDrawnClass, kakouneBaseTheme],
    kakouneEditorAttributes,
    kakouneLineCursor,
    createPromptHandler(),
    compositionObserver(takesText),
    EditorState.transactionFilter.of(tr => (isComposedInput(tr) && !takesText(tr.startState) ? [] : tr)),
    Prec.highest(
      keymap.of([
        {
          key: "Enter",
          run(view) {
            // Swallow Enter in select mode so the default keymap doesn't insert a newline.
            // It may still be the character of `f` or `r`.
            return handlePromptKey(view, "<Enter>") ||
              (!isKakouneMode(view.state, "insert") && (processKey(view, "<Enter>") || true));
          }
        },
        {
          key: "Backspace",
          run(view) {
            // Swallow Backspace in select mode so the default keymap doesn't delete
            return handlePromptKey(view, "<Backspace>") ||
              (!isKakouneMode(view.state, "insert") && (processKey(view, "<Backspace>") || true));
          }
        },
        {
          key: "Escape",
          run(view) {
            if (handlePromptKey(view, "<Esc>")) {
              return true;
            }

            processKey(view, "<Esc>");
            return true;
          }
        }
      ])
    ),
    search(),
    createKakouneHandler()
  ];

  if (options.onWhichKey) {
    extensions.push(kakouneWhichKeyFacet.of(options.onWhichKey));
  }
  if (options.onGotoFile) {
    extensions.push(kakouneGotoFileFacet.of(options.onGotoFile));
  }
  if (options.onGotoBuffer) {
    extensions.push(kakouneGotoBufferFacet.of(options.onGotoBuffer));
  }
  if (options.onPipe) {
    extensions.push(kakounePipeFacet.of(options.onPipe));
  }
  if (options.onExecuteCommand) {
    extensions.push(kakouneExecuteCommandFacet.of(options.onExecuteCommand));
  }

  return extensions;
}

/** Retrieves the current Kakoune state from an editor state. */
export function getKakouneState(state: EditorState): KakouneState {
  return state.field(kakouneStateField);
}

/** Checks whether the editor is currently in the given Kakoune mode. */
export function isKakouneMode(state: EditorState, mode: KakouneMode): boolean {
  return state.field(kakouneStateField).mode === mode;
}
