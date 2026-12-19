import CodeMirror from "codemirror";
import "codemirror/lib/codemirror.css";
import "codemirror/mode/javascript/javascript";
import { KakouneEngine, kakouneWasm } from "codemirror-kakoune-cm5/wasm";
import { openKakrcDialog, shellFromExec, shellSupported, type KakouneShell } from "kakoune-wasm";
import "../style.css";

const modePill = document.querySelector<HTMLElement>("#mode-pill")!;

// Same theme as the CM5 playground (picked in its settings).
document.body.dataset.theme = localStorage.getItem("codemirror-kakoune.cm5.theme") ?? "night";

// Your kakrc, checked and saved by the "kakrc" dialog. Loaded after the
// bundled kakrc (filetypes, colorschemes, the standard commands). Shared with
// the CodeMirror 6 WASM page.
const KAKRC_KEY = "codemirror-kakoune:wasm-kakrc";
const userKakrc = localStorage.getItem(KAKRC_KEY) ?? "";

// Shell commands (%sh{}, |, !, $) run in a Linux VM in the page: unkernel,
// the Linux kernel compiled to WebAssembly, booting a busybox system. Opt in
// (a 13 MB download), and only in browsers with JSPI. Shared with the
// CodeMirror 6 WASM page.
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

function editor(parent: HTMLElement, value: string, bufferName: string) {
  const cm = CodeMirror(parent, { value, mode: "javascript", lineNumbers: true });
  kakouneWasm(cm, {
    engine,
    bufferName,
    onModeChange: (mode) => { modePill.textContent = mode; },
  });
  return cm;
}

const main = editor(document.querySelector("#editor-main")!, [
  "function renderGreeting(name) {",
  "  const greeting = `Hello, ${name}!`;",
  "  console.log(greeting);",
  "  return greeting;",
  "}",
  "",
  "// This is upstream Kakoune compiled to WebAssembly: every key below is",
  "// handled by Kakoune itself, CodeMirror 5 only renders.",
  "//   %  s greeting<ret>   select every match",
  "//   <a-s>  :  ?  <c-r>   and the rest of Kakoune",
  "renderGreeting(\"CodeMirror\");",
].join("\n"), "main.js");

const notes = editor(document.querySelector("#editor-notes")!, [
  "Second editor, same Kakoune server.",
  "Yank (y) in one editor, paste (p) in the other.",
].join("\n"), "notes.txt");

main.focus();
window.addEventListener("resize", () => { main.refresh(); notes.refresh(); });

// Handy from the devtools console (and for end-to-end checks).
Object.assign(window, { kakoune: { engine, editors: [main, notes] } });
