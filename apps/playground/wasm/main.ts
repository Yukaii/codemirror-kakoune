import { EditorView, highlightActiveLine, highlightSpecialChars, lineNumbers } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { javascript } from "@codemirror/lang-javascript";
import { defaultHighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { KakouneEngine, kakouneWasm } from "codemirror-kakoune/wasm";
import { buildPlaygroundEditorTheme, playgroundThemes } from "../themes";
import "../style.css";

const modePill = document.querySelector<HTMLElement>("#mode-pill")!;

// One Kakoune server for the page; each editor is a client of it, so they
// share registers, options and hooks like `kak -c` sessions do.
const engine = await KakouneEngine.load();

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
