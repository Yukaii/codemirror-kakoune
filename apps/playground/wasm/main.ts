import { EditorView, highlightActiveLine, highlightSpecialChars, lineNumbers } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { javascript } from "@codemirror/lang-javascript";
import { defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { KakouneEngine, kakouneWasm } from "codemirror-kakoune/wasm";
import { openKakrcDialog, shellFromExec, shellSupported, type KakouneShell } from "kakoune-wasm";
import { buildPlaygroundEditorTheme, playgroundThemes } from "../themes";
import "../style.css";

const modePill = document.querySelector<HTMLElement>("#mode-pill")!;

// Your kakrc, checked and saved by the "kakrc" dialog. Loaded after the
// bundled kakrc (filetypes, colorschemes, the standard commands).
const KAKRC_KEY = "codemirror-kakoune:wasm-kakrc";
const userKakrc = localStorage.getItem(KAKRC_KEY) ?? "";

// Shell commands (%sh{}, |, !, $) run in a Linux VM in the page: unkernel,
// the Linux kernel compiled to WebAssembly, booting a busybox system. Opt in
// (a 13 MB download), and only in browsers with JSPI.
const SHELL_KEY = "codemirror-kakoune:wasm-shell";
const shellButton = document.querySelector<HTMLButtonElement>("#shell-button")!;
const shellNote = document.querySelector<HTMLElement>("#shell-note")!;
const wantShell = localStorage.getItem(SHELL_KEY) === "on";

async function bootShell(): Promise<KakouneShell> {
  const t0 = performance.now();
  const { createKernel } = await import("unkernel/web");
  const vm = await createKernel({ log: () => {} });
  shellNote.hidden = false;
  shellNote.querySelector("span")!.textContent = `busybox on Linux, booted in ${Math.round(performance.now() - t0)} ms`;
  return shellFromExec((file, args, options) => vm.exec(file, args, { ...options, user: "root", cwd: "/root" }));
}

let shell: KakouneShell | undefined;
if (!shellSupported()) {
  shellButton.disabled = true;
  shellButton.title = "Needs JSPI (WebAssembly.Suspending): Chrome/Edge 137+, Firefox 153+, Safari 27+";
} else if (wantShell) {
  modePill.textContent = "booting Linux…";
  shell = await bootShell();
}
shellButton.querySelector("strong")!.textContent = shell ? "on" : "off";
shellButton.addEventListener("click", () => {
  localStorage.setItem(SHELL_KEY, shell ? "off" : "on");
  location.reload();
});

// Only fetched when the shell is on: kakoune-wasm leaves the shell build out otherwise.
const shellBuild = () => import("kakoune-wasm/shell");

// One Kakoune server for the page; each editor is a client of it, so they
// share registers, options and hooks like `kak -c` sessions do.
const engine = await KakouneEngine.load({ kakrc: true, userKakrc, shell, shellBuild });

document.querySelector("#kakrc-button")!.addEventListener("click", () => {
  void openKakrcDialog({
    initial: userKakrc,
    // With the shell on, %sh{} lines are checked for real instead of skipped.
    check: { shell, shellBuild },
    onSave: (kakrc) => {
      if (kakrc.trim()) localStorage.setItem(KAKRC_KEY, kakrc);
      else localStorage.removeItem(KAKRC_KEY);
      location.reload();
    },
  });
});

function editor(parent: HTMLElement, doc: string, bufferName: string) {
  return new EditorView({
    parent,
    state: EditorState.create({
      doc,
      extensions: [
        lineNumbers(),
        highlightSpecialChars(),
        highlightActiveLine(),
        javascript({ typescript: true }),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        buildPlaygroundEditorTheme(playgroundThemes.night),
        kakouneWasm({
          engine,
          bufferName,
          onModeChange: (mode) => { modePill.textContent = mode; },
        }),
      ],
    }),
  });
}

const main = editor(document.querySelector("#editor-main")!, [
  "function renderGreeting(name) {",
  "  const greeting = `Hello, ${name}!`;",
  "  console.log(greeting);",
  "  return greeting;",
  "}",
  "",
  "// This is upstream Kakoune compiled to WebAssembly: every key below is",
  "// handled by Kakoune itself, CodeMirror only renders.",
  "//   %  s greeting<ret>   select every match",
  "//   <a-s>  :  ?  <c-r>   and the rest of Kakoune",
  "renderGreeting(\"CodeMirror\");",
].join("\n"), "main.ts");

const notes = editor(document.querySelector("#editor-notes")!, [
  "Second editor, same Kakoune server.",
  "Yank (y) in one editor, paste (p) in the other.",
].join("\n"), "notes.txt");

main.focus();

// Handy from the devtools console (and used by the end-to-end checks).
Object.assign(window, { kakoune: { engine, views: [main, notes] } });
