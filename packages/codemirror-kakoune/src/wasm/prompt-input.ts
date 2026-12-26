// A text field that has the focus while a Kakoune prompt is open.
//
// The prompt lives in Kakoune, so without a field of its own an input method
// would compose into the document. Plain keys take the same way to Kakoune as
// in the editor; only text that was composed is read from the field.
//
// To the rest of the page, the editor keeps the focus meanwhile: an app that
// saves or closes an editor when it loses the focus must not do so for a prompt.

import { EditorView } from "@codemirror/view";

export interface PromptInputHandlers {
  /** Returns whether Kakoune takes the key. */
  keydown(event: KeyboardEvent): boolean;
  /** Runs the editor's own key bindings, for a key that Kakoune leaves. */
  shortcut(event: KeyboardEvent): boolean;
  beforeinput(event: InputEvent): void;
  paste(event: ClipboardEvent): void;
  /** Composed text, once it is final. */
  text(text: string): void;
  /** The text of the prompt, to compose next to it. */
  anchor(): Element | null | undefined;
}

export class PromptInput {
  private readonly field: HTMLTextAreaElement;
  private readonly focusEvents = ["focus", "blur", "focusin", "focusout"] as const;
  /** A prompt is open. */
  private open = false;

  constructor(private readonly view: EditorView, private readonly on: PromptInputHandlers) {
    const field = (this.field = view.dom.ownerDocument.createElement("textarea"));
    field.className = "cm-kakoune-prompt-input";
    field.rows = 1;
    field.tabIndex = -1;
    field.spellcheck = false;
    for (const name of ["autocorrect", "autocapitalize", "autocomplete"]) field.setAttribute(name, "off");
    field.setAttribute("aria-label", "Kakoune prompt");
    field.setAttribute("aria-hidden", "true");
    field.addEventListener("keydown", (event) => {
      if (!on.keydown(event) && !event.isComposing && event.keyCode !== 229 && on.shortcut(event)) event.preventDefault();
    });
    field.addEventListener("beforeinput", on.beforeinput as (event: Event) => void);
    field.addEventListener("paste", on.paste);
    field.addEventListener("compositionstart", () => this.place());
    field.addEventListener("compositionend", (event) => {
      field.classList.remove("cm-kakoune-prompt-composing");
      field.value = "";
      if (event.data) on.text(event.data);
    });
    view.dom.append(field);

    for (const type of this.focusEvents) view.dom.addEventListener(type, this.hideFocusChange, true);
    // Its own events are only left when the focus comes from or goes to
    // something else than the editor's text, or the page gets or loses it.
    for (const type of ["focus", "blur"])
      field.addEventListener(type, (event) =>
        void view.contentDOM.dispatchEvent(new FocusEvent(type, { relatedTarget: (event as FocusEvent).relatedTarget })));
    // CodeMirror derives `focusChanged` and the `cm-focused` class from this.
    const hasFocus = Object.getOwnPropertyDescriptor(EditorView.prototype, "hasFocus")!.get!;
    Object.defineProperty(view, "hasFocus", {
      configurable: true,
      get: () => hasFocus.call(view) || (this.hasFocus && field.ownerDocument.hasFocus()),
    });
  }

  private get hasFocus() {
    return this.view.root.activeElement === this.field;
  }

  /** Hides that the focus moves between the editor's text and the field. */
  private readonly hideFocusChange = (event: FocusEvent) => {
    const own: unknown[] = [this.field, this.view.contentDOM];
    if (own.includes(event.target) && own.includes(event.relatedTarget)) event.stopImmediatePropagation();
    // Coming back to an editor with an open prompt, or a click on its text. On
    // the last event of the focus: moving it on sooner would leave that out.
    if (event.type === "focusin" && event.target === this.view.contentDOM && this.open) this.field.focus({ preventScroll: true });
  };

  /** Follows Kakoune's mode; takes the focus from the editor only, and gives it back. */
  setMode(mode: string) {
    // `<c-r>` in a prompt waits for a key ("next-key[...]"), and then the prompt goes on.
    if (mode.startsWith("next-key")) return;
    this.open = mode === "prompt";
    if (this.open) {
      this.field.removeAttribute("aria-hidden");
      if (this.view.hasFocus) this.field.focus({ preventScroll: true });
    } else {
      this.leave();
      this.field.setAttribute("aria-hidden", "true");
    }
  }

  private leave() {
    // Not `contentDOM.focus()`: Chrome then puts the caret at the start of the
    // text, which CodeMirror would take for a selection of the user's.
    if (this.hasFocus) this.focusEditor();
  }

  private focusEditor() {
    const { view } = this;
    view.focus();
    // CodeMirror does not restore the selection if it has not heard of the
    // prompt's focus yet: a quick `/<esc>` is over before the browser says so.
    const { anchor, head } = view.state.selection.main;
    const from = view.domAtPos(anchor), to = view.domAtPos(head);
    (view.root as Document).getSelection()?.setBaseAndExtent(from.node, from.offset, to.node, to.offset);
  }

  /** Show the text being composed after the prompt's text. */
  private place() {
    const outer = this.view.dom.getBoundingClientRect();
    const anchor = this.on.anchor()?.getBoundingClientRect();
    const { style, classList } = this.field;
    style.left = `${anchor ? Math.max(0, Math.min(anchor.right, outer.right - 40) - outer.left) : 0}px`;
    style.bottom = `${anchor ? Math.max(0, outer.bottom - anchor.bottom) : 0}px`;
    classList.add("cm-kakoune-prompt-composing");
  }

  destroy() {
    this.open = false;
    if (this.hasFocus) {
      const { contentDOM } = this.view;
      contentDOM.focus({ preventScroll: true });
      // The view may be in the middle of an update; see `leave`.
      queueMicrotask(() => {
        if (this.view.root.activeElement === contentDOM) this.focusEditor();
      });
    }
    for (const type of this.focusEvents) this.view.dom.removeEventListener(type, this.hideFocusChange, true);
    delete (this.view as { hasFocus?: boolean }).hasFocus;
    this.field.remove();
  }
}
