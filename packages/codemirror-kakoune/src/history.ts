import type { EditorView } from "@codemirror/view";

/** Undo and redo of the host; return false when there was nothing to undo or redo. */
export interface KakouneHistory {
  undo: (view: EditorView) => boolean | void;
  redo: (view: EditorView) => boolean | void;
}
