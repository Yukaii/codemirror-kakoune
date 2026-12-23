# CodeMirror Kakoune CM5

[![npm version](https://img.shields.io/npm/v/codemirror-kakoune-cm5)](https://www.npmjs.com/package/codemirror-kakoune-cm5)
[![JSR](https://jsr.io/badges/@ykmade/codemirror-kakoune-cm5)](https://jsr.io/@ykmade/codemirror-kakoune-cm5)

CodeMirror 5 adapter over the shared [`kakoune-core-js`](../kakoune-core) engine, adhering to CodeMirror 5's native `keyMap` architecture.

---

## Installation

```bash
npm install codemirror-kakoune-cm5 codemirror@^5.65.0
# or
pnpm add codemirror-kakoune-cm5 codemirror@^5.65.0
```

Or via [JSR](https://jsr.io/@ykmade/codemirror-kakoune-cm5):

```bash
npx jsr add @ykmade/codemirror-kakoune-cm5
```

---

## Quick Start

```typescript
import CodeMirror from "codemirror";
import { kakoune } from "codemirror-kakoune-cm5";

const editor = CodeMirror(document.querySelector("#editor"), {
  lineNumbers: true,
  tabSize: 2
});

kakoune(editor, {
  initialMode: "select",
  onWhichKey: (pending, items) => {
    // Optional hook for which-key UI
  },
  onPrompt: prompt => {
    // Optional hook for regex select (s) / split (S) UI
  }
});
```

---

## Real Kakoune (WebAssembly)

`codemirror-kakoune-cm5/wasm` runs upstream Kakoune itself, compiled to WebAssembly
by [`kakoune-wasm`](../kakoune-wasm), instead of the JavaScript reimplementation.
Every key goes to Kakoune; CodeMirror 5 renders the document, Kakoune's selections
and its status line, prompts, menus and info boxes.

```bash
npm install codemirror-kakoune-cm5 kakoune-wasm codemirror@^5.65.0   # kakoune-wasm is an optional peer
```

```typescript
import CodeMirror from "codemirror";
import { KakouneEngine, kakouneWasm } from "codemirror-kakoune-cm5/wasm";

const engine = await KakouneEngine.load();   // ~780 kB gzipped, shared by all editors
const editor = CodeMirror(document.querySelector("#editor")!, {
  value: "Hello, Kakoune!",
  lineNumbers: true
});

const handle = kakouneWasm(editor, { engine });
// handle.destroy() detaches listeners, restores the previous keyMap, and closes the session.
```

- Kakoune's undo, registers, macros, `:` commands, regex selections and mappings all work.
  Editors on one engine share registers (yank in one, paste in another).
- Edits and selections made through CodeMirror 5 (IME, drag and drop, programmatic calls)
  are forwarded to Kakoune, so the two stay in sync.
- `kakouneSession(editor)?.exec("set-option global indentwidth 2")` runs Kakoune commands;
  `KakouneEngine.load({ config, kakrc, userKakrc })` configures the server.
- `:w`, `:q`, `:e`, `:b` and the like show an error, unless you handle them and return true, or a
  Promise of it: `onCommand: ({ name, args }) => name === "write" && save(args[0])`, where `save`
  tells whether it did.
- If Kakoune can't open a session, or fails later (which goes for all editors of the engine), the
  handle is destroyed, so the editor is a plain one again, and `onError(error, editor)` is called.
  Without `onError`, `kakouneWasm()` throws an error that it knows at once, and others are logged.
- A `paste` handler that you add with `editor.on()` before `kakouneWasm()` can keep a paste from
  Kakoune with `event.preventDefault()`.
- No shell exists in WebAssembly: `%sh{}`, `|`, `!` and `$` fail with an error, unless the
  engine gets one (`KakouneEngine.load({ shell, shellBuild: () => import("kakoune-wasm/shell") })`). The editor refuses host edits and
  selections while a shell command runs.

### Fitting it into your app's UI

The status line can live outside the editor; the prompt menu, completion menu and
info boxes always stay in the editor.

```typescript
// Move the built-in status line into your own status bar.
kakouneWasm(editor, { engine, statusParent: document.querySelector("#status-bar")! });

// Or draw it yourself: `left` / `right` are elements styled with Kakoune's faces.
kakouneWasm(editor, {
  engine,
  renderStatus: ({ left, right }) => myStatusBar.replaceChildren(left, right),
  onModeChange: (mode) => (modeBadge.textContent = mode),
  // Kakoune's own selections. `editor.listSelections()` may differ: CodeMirror 5
  // merges touching ranges (the editor turns `selectionsMayTouch` on to avoid it).
  onSelectionChange: ({ ranges, main }) => (selCount.textContent = `${ranges.length} sels`)
});
```

`handle.mode` and `handle.selections` give the current values at any time.

While Kakoune is attached, the editor's `selectionsMayTouch` option is on, so that
selections next to each other stay apart like in Kakoune; `handle.destroy()`
restores the previous value. Keep this in mind if your own code relies on
CodeMirror merging touching selections.

### Theming Kakoune's UI

Kakoune's faces color the status line, menus and info boxes as inline styles.
A named color uses `var(--kak-<name>, …)`, so CSS can remap the terminal palette
(`--kak-blue`, `--kak-bright-black`…). A `default` color on a surface uses
`var(--kak-face-fg, inherit)` / `var(--kak-face-bg, transparent)`, so a surface
can get colors from CSS without a colorscheme. An inline face style wins over a
plain `background` rule, so set these variables instead:

```css
.cm-kakoune-info, .cm-kakoune-menu, .cm-kakoune-prompt-menu { --kak-face-bg: white; --kak-face-fg: #333; }
.cm-kakoune-status { --kak-face-bg: #f4f4f4; }
```

| Variable | Default | Used for |
|---|---|---|
| `--kak-face-fg` / `--kak-face-bg` | `inherit` / `transparent` | `default` face colors of a surface (status line, menus, info box) |
| `--kak-<color>` | Tomorrow Night palette | named Kakoune colors (`--kak-blue`, `--kak-bright-white`…) |
| `--kak-default-fg` / `--kak-default-bg` | `CanvasText` / `Canvas` | `default` colors swapped by `+r` (reverse) |
| `--kak-font` | `monospace` | font of the panel, menus, info boxes and a detached status line |
| `--kak-line-height` | `1.4` | their line height |
| `--kak-selection` | `rgba(129, 162, 190, 0.3)` | selected text in the buffer |
| `--kak-cursor` / `--kak-cursor-secondary` | `rgba(197, 200, 198, 0.75)` / `rgba(129, 162, 190, 0.6)` | main and other cursors |
| `--kak-cursor-fg` | `inherit` | text under a cursor |
| `--kak-insert-cursor` | `currentColor` | cursors in insert mode |

With `statusParent`, set `--kak-font: inherit` on your bar to use its font.

---

## Key Features

- **Motions**: `h j k l`, `w b e`, `W B E`, `0 $`, `g h/l/k/j/g`, `G h/l/k/j/g/G`, `count+G`
- **Selections & Lines**: `x` (select line), `%` (select all), `<A-j>` (join lines), `<A-J>` (join lines & select spaces), `_` (trim whitespace)
- **Transformations**: `~` (uppercase), `` ` `` (lowercase), `<A-`>` (swap case)
- **Edits**: `d` (delete), `c` (change), `y` (yank), `p` (paste after), `P` (paste before), `o` (open below), `O` (open above), `<A-o>` / `<A-O>` (empty lines)
- **Regex & Search**: `s` (select matches), `S` (split selection)
- **History**: `u` (undo), `U` (redo)

---

## License

MIT
