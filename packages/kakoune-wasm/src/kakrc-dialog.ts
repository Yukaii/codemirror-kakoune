// A framework-free dialog for bringing a desktop kakrc to the browser: paste
// it, check it with checkKakrc(), review what can't work here, save the rest.

import { checkKakrc, type CheckKakrcOptions, type KakrcReport, type KakrcUnitReport } from "./kakrc.js";

export interface KakrcDialogOptions {
  /** The web kakrc saved so far, shown for editing. */
  initial?: string;
  /** Persist the checked kakrc (failing commands commented out). The host usually reloads after. */
  onSave(kakrc: string): void | Promise<void>;
  /** Label of the save button. Default "Save and reload". */
  saveLabel?: string;
  /** Passed to checkKakrc, e.g. `{ shell }` when the host runs shell commands. */
  check?: CheckKakrcOptions;
}

const STYLE_ID = "kakoune-kakrc-dialog-style";
// System colors (Canvas/CanvasText) follow the host page's `color-scheme`, so
// the dialog is dark on a dark page without its own theme.
const CSS = `
.kak-kakrc-dialog { width: min(760px, calc(100vw - 2rem)); max-height: calc(100vh - 2rem);
  padding: 0; border: 1px solid color-mix(in srgb, CanvasText 25%, transparent); border-radius: 8px;
  background: Canvas; color: CanvasText; font: 13px/1.5 system-ui, sans-serif; }
.kak-kakrc-dialog::backdrop { background: rgb(0 0 0 / 0.5); }
.kak-kakrc-dialog form { display: flex; flex-direction: column; gap: 0.75rem; padding: 1rem 1.25rem; }
.kak-kakrc-dialog h2 { margin: 0; font-size: 1.05rem; }
.kak-kakrc-dialog p { margin: 0; opacity: 0.8; }
.kak-kakrc-dialog textarea { min-height: 14rem; resize: vertical; padding: 0.5rem; font: 12px/1.45 ui-monospace, monospace;
  background: color-mix(in srgb, CanvasText 4%, Canvas); color: inherit; border: 1px solid color-mix(in srgb, CanvasText 20%, transparent); border-radius: 4px; tab-size: 4; }
.kak-kakrc-summary { font-weight: 600; }
.kak-kakrc-report { list-style: none; margin: 0; padding: 0; max-height: 12rem; overflow: auto; display: flex; flex-direction: column; gap: 0.35rem; }
.kak-kakrc-report li { padding: 0.3rem 0.5rem; border-left: 3px solid; border-radius: 2px; background: color-mix(in srgb, CanvasText 4%, Canvas); }
.kak-kakrc-report li[data-status="failed"] { border-color: #d9534f; }
.kak-kakrc-report li[data-status="needs-shell"] { border-color: #8a8a8a; }
.kak-kakrc-report li[data-status="warning"] { border-color: #e0a526; }
.kak-kakrc-report code { display: block; font: 12px/1.4 ui-monospace, monospace; white-space: pre; overflow: hidden; text-overflow: ellipsis; opacity: 0.75; }
.kak-kakrc-actions { display: flex; gap: 0.5rem; justify-content: flex-end; flex-wrap: wrap; }
.kak-kakrc-actions .kak-kakrc-spacer { flex: 1; }
.kak-kakrc-dialog button { font: inherit; padding: 0.3rem 0.8rem; border-radius: 4px; cursor: pointer;
  border: 1px solid color-mix(in srgb, CanvasText 25%, transparent); background: color-mix(in srgb, CanvasText 6%, Canvas); color: inherit; }
.kak-kakrc-dialog button[data-primary] { background: #3d6fd9; border-color: #3d6fd9; color: white; }
.kak-kakrc-dialog button:disabled { opacity: 0.45; cursor: default; }
.kak-kakrc-dialog [hidden] { display: none; }
`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  Object.assign(e, props);
  e.append(...children);
  return e;
}

function item(u: KakrcUnitReport, status: string, message: string) {
  const range = u.startLine === u.endLine ? `line ${u.startLine}` : `lines ${u.startLine}–${u.endLine}`;
  // The error starts with its own "line N:col: ", which the heading already says.
  const text = message.replace(/^line \d+:\d+: /, "");
  const li = el("li", {}, el("strong", { textContent: `${range}: ` }), text, el("code", { textContent: u.text.split("\n")[0] }));
  li.dataset.status = status;
  return li;
}

/** Open the "import your kakrc" dialog. Resolves when it is closed. */
export function openKakrcDialog(options: KakrcDialogOptions): Promise<void> {
  if (!document.getElementById(STYLE_ID)) document.head.append(el("style", { id: STYLE_ID, textContent: CSS }));

  const textarea = el("textarea", {
    value: options.initial ?? "",
    spellcheck: false,
    placeholder: "# Paste your kakrc here, e.g.\nset-option global tabstop 4\nmap global user c ':comment-line<ret>'",
  });
  textarea.setAttribute("aria-label", "kakrc");
  const summary = el("div", { className: "kak-kakrc-summary", hidden: true });
  const report = el("ul", { className: "kak-kakrc-report", hidden: true });
  const check = el("button", { type: "button", textContent: "Check" });
  const save = el("button", { type: "button", textContent: options.saveLabel ?? "Save and reload", disabled: true });
  save.dataset.primary = "";
  const clear = el("button", { type: "button", textContent: "Clear saved kakrc" });
  const cancel = el("button", { type: "button", textContent: "Cancel" });

  const dialog = el("dialog", { className: "kak-kakrc-dialog" }, el("form", { method: "dialog" },
    el("h2", { textContent: "Import your kakrc" }),
    el("p", { textContent: "Paste your desktop kakrc and press Check. Each command is tried on its own; ones that can't work in the browser (anything using %sh{}, plugins, missing commands) are kept as comments, so nothing is lost. Commands inside hooks and command bodies only run later, so they aren't checked." }),
    textarea, summary, report,
    el("div", { className: "kak-kakrc-actions" }, clear, el("span", { className: "kak-kakrc-spacer" }), cancel, check, save),
  ));

  let checked: KakrcReport | null = null;
  textarea.addEventListener("input", () => { checked = null; save.disabled = true; });

  check.addEventListener("click", async () => {
    check.disabled = true;
    check.textContent = "Checking…";
    try {
      checked = await checkKakrc(textarea.value, options.check);
    } catch (e) {
      summary.hidden = false;
      summary.textContent = `Check failed: ${(e as Error).message}`;
      return;
    } finally {
      check.disabled = false;
      check.textContent = "Check";
    }
    const { counts, units } = checked;
    const warnings = units.filter((u) => u.warnings.length);
    summary.hidden = false;
    summary.textContent = units.length === 0
      ? "No commands found."
      : `${counts.ok} of ${units.length} work here` +
        (counts["needs-shell"] ? `, ${counts["needs-shell"]} ${counts["needs-shell"] === 1 ? "needs" : "need"} a shell` : "") +
        (counts.failed ? `, ${counts.failed} failed` : "") +
        (warnings.length ? `, ${warnings.length} with warnings` : "") + ".";
    report.replaceChildren(
      ...units.filter((u) => u.status !== "ok").map((u) => item(u, u.status, u.error ?? "")),
      ...warnings.map((u) => item(u, "warning", u.warnings.join("; "))),
    );
    report.hidden = report.childElementCount === 0;
    save.disabled = false;
  });

  const finish = async (kakrc: string) => {
    save.disabled = clear.disabled = true;
    await options.onSave(kakrc);
    dialog.close();
  };
  save.addEventListener("click", () => checked && finish(checked.kakrc));
  clear.addEventListener("click", () => {
    if (confirm("Remove the saved kakrc from this browser?")) void finish("");
  });
  cancel.addEventListener("click", () => dialog.close());

  document.body.append(dialog);
  dialog.showModal();
  textarea.focus();
  return new Promise((resolve) => dialog.addEventListener("close", () => { dialog.remove(); resolve(); }, { once: true }));
}
