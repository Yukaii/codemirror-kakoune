# CodeMirror Kakoune

[![npm version](https://img.shields.io/npm/v/codemirror-kakoune)](https://www.npmjs.com/package/codemirror-kakoune)
[![JSR](https://jsr.io/badges/@ykmade/codemirror-kakoune)](https://jsr.io/@ykmade/codemirror-kakoune)

A CodeMirror 6 extension that brings Kakoune's selection-first modal editing paradigm into modern browsers.

---

## Installation

```bash
npm install codemirror-kakoune @codemirror/state @codemirror/view
# or
pnpm add codemirror-kakoune @codemirror/state @codemirror/view
```

Or via [JSR](https://jsr.io/@ykmade/codemirror-kakoune):

```bash
npx jsr add @ykmade/codemirror-kakoune
```

---

## Usage

```typescript
import { basicSetup, EditorView } from "codemirror";
import { EditorState } from "@codemirror/state";
import { kakoune } from "codemirror-kakoune";

const view = new EditorView({
  state: EditorState.create({
    doc: "Hello, Kakoune!",
    extensions: [
      basicSetup,
      kakoune({
        initialMode: "select", // "select" (default) or "insert"
        onWhichKey: (pending, items) => {
          // Optional hook for which-key UI
        }
      })
    ]
  }),
  parent: document.querySelector("#editor")
});
```

---

## Real Kakoune (WebAssembly)

`codemirror-kakoune/wasm` runs upstream Kakoune itself, compiled to WebAssembly
by [`kakoune-wasm`](../kakoune-wasm), instead of the JavaScript reimplementation.
Every key goes to Kakoune; CodeMirror renders the document, Kakoune's selections
and its status line, prompts, menus and info boxes.

```bash
npm install codemirror-kakoune kakoune-wasm   # kakoune-wasm is an optional peer
```

```ts
import { EditorView } from "@codemirror/view";
import { KakouneEngine, kakouneWasm } from "codemirror-kakoune/wasm";

const engine = await KakouneEngine.load();   // ~780 kB gzipped, shared by all editors
new EditorView({
  doc: "Hello, Kakoune!",
  extensions: [kakouneWasm({ engine })],
  parent: document.querySelector("#editor")!,
});
```

- Kakoune's undo, registers, macros, `:` commands, regex selections and mappings all work.
  Editors on one engine share registers (yank in one, paste in another).
- Edits made through CodeMirror (IME, drag and drop, other extensions, `view.dispatch`)
  are forwarded to Kakoune, so the two stay in sync.
- `kakouneSession(view)?.exec("set-option global indentwidth 2")` runs Kakoune commands;
  `KakouneEngine.load({ config, kakrc, userKakrc })` configures the server. To let users
  bring their own kakrc, see `checkKakrc` and `openKakrcDialog` in
  [kakoune-wasm](../kakoune-wasm/README.md#your-kakrc).
- No shell exists in WebAssembly: `%sh{}`, `|`, `!` and `$` fail with an error, unless the
  engine gets one (`KakouneEngine.load({ shell, shellBuild: () => import("kakoune-wasm/shell") })`, e.g. a Linux VM in the page; see
  [kakoune-wasm](../kakoune-wasm/README.md#shell-commands-experimental)). The editor is
  read-only while a shell command runs.
- Kakoune's insert-mode completion is limited to prompts by default (`autocomplete prompt`),
  so it does not compete with CodeMirror's.

### Fitting it into your app's UI

The status line can live outside the editor; the prompt menu, completion menu and
info boxes always stay in the editor.

```ts
// Move the built-in status line into your own status bar.
kakouneWasm({ engine, statusParent: document.querySelector("#status-bar")! });

// Or draw it yourself: `left` / `right` are elements styled with Kakoune's faces.
kakouneWasm({
  engine,
  renderStatus: ({ left, right }) => myStatusBar.replaceChildren(left, right),
  onModeChange: (mode) => (modeBadge.textContent = mode),
  onSelectionChange: ({ ranges, main }) => (selCount.textContent = `${ranges.length} sels`),
});
```

`view.state.field(kakouneModeField)` and `view.state.field(kakouneSelectionsField)`
give the current values at any time.

### Key handlers of your own

`kakouneWasm()` handles keys at `Prec.highest`, but extensions of equal precedence
run in config order. If you add Kakoune after your own config (a compartment
filled later, `StateEffect.appendConfig`), your own `Prec.highest` key handlers run
first and also see the keys Kakoune takes: Enter would both confirm a Kakoune
prompt and run your Enter binding. Put `kakouneInput()` in your base config before
them:

```ts
import { kakouneInput } from "codemirror-kakoune/wasm";

new EditorView({
  extensions: [kakouneInput(), Prec.highest(keymap.of(myKeys)), kakouneCompartment.of([])],
});
// Later: kakouneCompartment.reconfigure(kakouneWasm({ engine }))
```

`kakouneInput()` does nothing while Kakoune is not active, and keys Kakoune leaves
(such as Cmd shortcuts on macOS) still reach the handlers after it. A compartment
keeps its place in the config, so declaring the Kakoune compartment before your
own handlers works too.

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
| `--kak-selection`, `--kak-cursor`, `--kak-cursor-secondary`, `--kak-insert-cursor` | | selections and cursors in the buffer |

With `statusParent`, set `--kak-font: inherit` on your bar to use its font.

## Features

- **Selection-First Motions**: `h`, `j`, `k`, `l`, `w`, `b`, `e`, `W`, `B`, `E`, `0`, `$`, `gh`, `gl`, `gk`, `gj`, `gg`, `G`.
- **Multiple Cursors & Block Selection**: Real multiple cursors and visual block rendering.
- **Search & Regex**: `/` (search forward), `?` (search backward), `s` (select matches), `S` (split matches), `*` (search current selection).
- **Line & Buffer Manipulation**: `x` (select line), `%` (select all), `<A-j>` (join lines), `<A-J>` (join lines and select spaces), `_` (trim whitespace).
- **Case Transformations**: `~` (uppercase), `` ` `` (lowercase), `<A-`>` (swap case).
- **Yank & Registers**: `y`, `p`, `P`, `R`, `"`, `q`/`Q` (macros).
- **Undo / Redo History**: `u`, `U`, `<A-u>`, `<A-U>` (selection history).
- **Object Selections**: `<A-i>` / `<A-a>` for parentheses, braces, brackets, quotes, and words.

---

## License

MIT
