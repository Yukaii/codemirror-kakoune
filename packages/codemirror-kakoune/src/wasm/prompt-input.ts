// A text field that has the focus while a Kakoune prompt is open.
//
// The prompt lives in Kakoune, so without a field of its own an input method
// would compose into the document. Plain keys take the same way to Kakoune as
// in the editor; only text that was composed is read from the field.

import type { EditorView } from "@codemirror/view";

export interface PromptInputHandlers {
  keydown(event: KeyboardEvent): void;
  beforeinput(event: InputEvent): void;
  paste(event: ClipboardEvent): void;
  /** Composed text, once it is final. */
  text(text: string): void;
  /** The text of the prompt, to compose next to it. */
  anchor(): Element | null | undefined;
}

export class PromptInput {
  private readonly field: HTMLTextAreaElement;

  constructor(private readonly view: EditorView, private readonly on: PromptInputHandlers) {
    const field = (this.field = view.dom.ownerDocument.createElement("textarea"));
    field.className = "cm-kakoune-prompt-input";
    field.rows = 1;
    field.tabIndex = -1;
    field.spellcheck = false;
    for (const name of ["autocorrect", "autocapitalize", "autocomplete"]) field.setAttribute(name, "off");
    field.setAttribute("aria-label", "Kakoune prompt");
    field.addEventListener("keydown", on.keydown);
    field.addEventListener("beforeinput", on.beforeinput as (event: Event) => void);
    field.addEventListener("paste", on.paste);
    field.addEventListener("compositionstart", () => this.place());
    field.addEventListener("compositionend", (event) => {
      field.classList.remove("cm-kakoune-prompt-composing");
      field.value = "";
      if (event.data) on.text(event.data);
    });
    view.dom.append(field);
  }

  /** Follows Kakoune's mode; takes the focus from the editor only, and gives it back. */
  setActive(active: boolean) {
    if (active) {
      if (this.view.hasFocus) this.field.focus({ preventScroll: true });
    } else if (this.view.root.activeElement === this.field) {
      this.view.focus();
    }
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
    this.field.remove();
  }
}
