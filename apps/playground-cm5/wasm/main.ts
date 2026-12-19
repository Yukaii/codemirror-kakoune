import CodeMirror from "codemirror";
import "codemirror/lib/codemirror.css";
import "codemirror/mode/javascript/javascript";
import { KakouneEngine, kakouneWasm } from "codemirror-kakoune-cm5/wasm";
import { openKakrcDialog } from "kakoune-wasm";
import "../style.css";

const modePill = document.querySelector<HTMLElement>("#mode-pill")!;

// Same theme as the CM5 playground (picked in its settings).
document.body.dataset.theme = localStorage.getItem("codemirror-kakoune.cm5.theme") ?? "night";

// Your kakrc, checked and saved by the "kakrc" dialog. Loaded after the
// bundled kakrc (filetypes, colorschemes, the standard commands). Shared with
// the CodeMirror 6 WASM page.
const KAKRC_KEY = "codemirror-kakoune:wasm-kakrc";
const userKakrc = localStorage.getItem(KAKRC_KEY) ?? "";

// No shell here: %sh{}, |, ! and $ report an error. The CodeMirror 6 WASM
// page can run them in a Linux VM.
// One Kakoune server for the page; each editor is a client of it, so they
// share registers, options and hooks like `kak -c` sessions do.
const engine = await KakouneEngine.load({ kakrc: true, userKakrc });

document.querySelector("#kakrc-button")!.addEventListener("click", () => {
  void openKakrcDialog({
    initial: userKakrc,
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
