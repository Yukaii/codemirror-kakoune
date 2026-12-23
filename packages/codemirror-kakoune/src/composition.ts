import { Transaction, type EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

// The browser lets an input method compose in the document whatever the mode:
// it can't be prevented, only undone.

/** States of editors in which a composition begins right now. */
const beginning = new WeakSet<EditorState>();

/**
 * For `isComposedInput`: sees the beginning of a composition before CodeMirror
 * does. Where the editor `takesText`, it deletes selected lines then, as
 * CodeMirror does by itself since 6.43.12: the browser would begin a new
 * composition in what is left of them, and leave the first piece of text there.
 */
export function compositionObserver(takesText: (state: EditorState) => boolean): Extension {
  const begin = (_event: Event, view: EditorView) => {
    const { state } = view;
    beginning.add(state);
    queueMicrotask(() => beginning.delete(state));
    const { main, ranges } = state.selection;
    if (view.compositionStarted || state.readOnly || !takesText(state)) return;
    if (main.empty || view.lineBlockAt(main.from).from === view.lineBlockAt(main.to).from) return;
    view.dispatch({
      changes: ranges.filter((range) => !range.empty).map(({ from, to }) => ({ from, to })),
      userEvent: "input",
    });
  };
  return EditorView.domEventObservers({ compositionstart: begin, compositionupdate: begin });
}

/** States of editors in which the browser may change the document although its input was prevented. */
const refused = new WeakSet<EditorState>();

/**
 * Call it on a `beforeinput` event that is prevented after a composition was
 * refused. When that is cancelled, Chrome deletes the selection all the same,
 * and what it leaves of a whole document can read as other text.
 */
export function refuseInput(view: EditorView): void {
  const { state } = view;
  refused.add(state);
  // The browser changes the document in the task of the event.
  setTimeout(() => refused.delete(state));
}

/** Whether a transaction is what an input method did, or the browser when it was refused. */
export function isComposedInput(tr: Transaction): boolean {
  if (!tr.docChanged) return false;
  if (tr.isUserEvent("input.type.compose")) return true;
  if (tr.isUserEvent("input.type") && refused.has(tr.startState)) return true;
  // Chrome deletes the selection when a refused composition is cancelled, and
  // CodeMirror deletes one of several lines when a composition begins.
  const deletes = tr.isUserEvent("input.type") || (tr.annotation(Transaction.userEvent) === "input" && beginning.has(tr.startState));
  let insertsText = false;
  tr.changes.iterChanges((_fromA, _toA, _fromB, _toB, inserted) => (insertsText ||= inserted.length > 0));
  return deletes && !insertsText;
}

/**
 * Ends a composition whose transactions are dropped; call it on its `input`
 * events. CodeMirror then puts the document's text back, which ends it in
 * Chrome without a `compositionend`, and CodeMirror ignores keys until that.
 */
export function endRefusedComposition(view: EditorView): void {
  // After CodeMirror read the change, which it does in a microtask as well.
  queueMicrotask(() => view.contentDOM.dispatchEvent(new CompositionEvent("compositionend")));
}
