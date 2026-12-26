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

### Using your own undo and selection drawing

```typescript
import { redo, undo } from "@codemirror/commands"; // or those of a collaborative editor

kakoune({
  history: { undo, redo }, // for `u` and `U`; kakoune() then adds no history() itself
  drawSelection: false     // no selections and no block cursor from kakoune()
});
```

With `drawSelection: false`, add `drawSelection()` or your own; the editor's `data-kakoune-mode`
attribute (`select` or `insert`) helps to style the cursor. `<` and `>` follow CodeMirror's
`indentUnit`.

All options can change later, with `kakoune()` in a `Compartment`: the mode, an open prompt and
pending keys stay. Changing `history` from the default to your own removes CodeMirror's history and
the undo steps in it, though. To switch without losing them, always pass `history`, and add
`history()` of `@codemirror/commands` yourself, outside the compartment.

By default, CodeMirror decides what an undo step is: an insertion typed with pauses of more than
half a second takes several `u`.

### Commands that need a callback

The JavaScript engine has no shell and no files, so these keys work only if you handle them:

| Keys | Options |
| :--- | :--- |
| `\|`, `<a-\|>` | `onPipe` |
| `:` | `onExecuteCommand`, `onGotoFile` (`:e`) or `onGotoBuffer` (`:b`) |

Without them the key does nothing except set `getKakouneState(state).commandError`, until the
next key. Prompts have no UI of their own: draw that of `|` from `pipePrompt` in the same state.

`onPipe` may return a promise. The editor stays usable until its output is there, which then
replaces the selections `|` was used on, wherever they are by then. If their text changed
meanwhile, or the promise is rejected, nothing is replaced and `commandError` says why.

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
  are forwarded to Kakoune, so the two stay in sync. The document wins: when a transaction
  filter changes or drops an edit of Kakoune's, Kakoune's buffer is corrected.
- In a `readOnly` editor, motions and selections work and edits report "buffer is read-only".
- An input method composes in insert mode and in prompts. In normal mode its text is ignored.
  On macOS, Option is Kakoune's Alt in normal mode, dead keys such as Option+i too. Where text is
  typed, dead keys begin an accent, and Option types `[`, `|`, `@` and the like on keyboards that have
  them there, but not letters such as å, ø or ß.
  While a prompt is open, the focus is in a hidden text field inside the editor. To your app the
  editor stays focused (`view.hasFocus`, `focusChanged`, `blur`), and your key bindings work.
  At several carets it composes at all of them, with two exceptions that CodeMirror has by itself too:
  carets one or two characters apart, where only one may get the text, and a main caret at the start of
  a line or on an empty one, where the first piece of the text stays in front of the rest.
  Use `@codemirror/view` 6.43.5 or newer for input methods. Older versions, which work otherwise, have
  these problems: in normal mode, an input method cancelled on an empty line moves the selection a line
  down, and one used at the end of a line moves the selection too; at several carets at the end of a
  line or on empty lines, every step of the composed text stays.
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

### Undo, saving and drawing by your app

```ts
import { history, redo, undo } from "@codemirror/commands";
import { drawSelection } from "@codemirror/view";
import { joinKakouneInsertion, kakouneWasm } from "codemirror-kakoune/wasm";

new EditorView({
  extensions: [
    kakouneWasm({
      engine,
      // `u` and `U` use your history. Any `(view) => boolean` will do, such as
      // the undo of a collaborative editor.
      history: { undo, redo },
      // `:w`, `:q`, `:e`, `:b`... are yours. Return true for what you have done.
      onCommand: async ({ name, args }, view) => {
        if (name !== "write") return false; // Kakoune shows an error
        await save(view.state.doc.toString(), args[0]);
        return true;
      },
      // No selections or cursors from Kakoune's side: CodeMirror's are visible.
      drawSelection: false,
    }),
    history({ joinToEvent: joinKakouneInsertion }),
    drawSelection(),
  ],
});
```

- **`history`**: without it, `u` is Kakoune's own undo. Its undo tree also holds edits made
  outside Kakoune, so `u` undoes another person's edit if that came last: set `history` in a
  collaborative editor. `u`, `U`, `<c-k>` and `<c-j>` are mapped inside Kakoune, so `fu`, `"u`,
  prompts and insert mode are unaffected; `: kakoune-host undo<ret>` does the same in a kakrc
  mapping. A `u` inside a kakrc mapping or `execute-keys` is still Kakoune's,
  and one in a macro runs when the macro is done. A kakrc's own mappings of the four keys have
  no effect.

  With CodeMirror's `history()`, each normal mode command and each insertion is one step, however
  long it takes, unless `<c-u>` ends one; what an input method composes is a part of the insertion.
  An insertion with cursor movements in it (`iab<right>cd<esc>`) is only one with `history({ joinToEvent: joinKakouneInsertion })`, since CodeMirror otherwise starts a new step
  for a change that doesn't touch the last one. If you have a `joinToEvent` already, return
  `joinKakouneInsertion(tr, isAdjacent) || yours(tr, isAdjacent)`.
- **`onCommand`** gets `{ name, force, args }`; `:wq` is a `write` and then a `quit`, if the write
  was done. Return true for a command that you have done, or a Promise of it, which `:wq` waits
  for. Anything else, also undefined or a Promise that rejects, shows an error, as for all of these
  commands without `onCommand`: none is ignored in silence. It also gets the
  aliases in a user's kakrc, but for those to a name with a `!`
  ([details](../kakoune-wasm/README.md#embedding)). Kakoune never leaves the editor's buffer
  (`ga` and `gf` too).
- **`drawSelection: false`**: `view.state.selection` holds Kakoune's selections as CodeMirror
  ranges, with carets in insert mode. A forward range ends after the character that Kakoune's
  cursor is on; `kakouneSelectionsField` has the cursor itself. The editor's
  `data-kakoune-mode` attribute (`select` or `insert`) helps to style the cursors.
- **`caretInNormalMode: true`**: Kakoune always selects at least one character, and commands of
  your app (bold, paste) act on what is selected. With this, a selection of one character is an
  empty one before it in `view.state.selection`; Kakoune itself, and what it draws, don't change.
  A single character that your app or the mouse selects stays selected until Kakoune moves.
- **`syncIndent: true`**: Kakoune's `indentwidth` and `tabstop` follow CodeMirror's `indentUnit`
  and `tabSize` in this editor, whatever a kakrc sets.

In insert mode, a selection made with the mouse or by your app stays until Kakoune types or moves,
and typing or pasting replaces it. To type for the user, dispatch a transaction, since
`kakouneSession(view).keys()` goes to Kakoune as it is. The editor scrolls to the cursor for the
user's own input only, not for an edit that someone else made.

To change these options later, put `kakouneWasm({ ... })` in a `Compartment` and reconfigure that:
Kakoune keeps its state. Only `engine`, `bufferName`, `statusParent` and whether there is a
`renderStatus` need a new start (reconfigure to `[]` first).

`await repairKakouneText(view)` makes Kakoune's text the document's again, if they differ, which they
never should. It resolves to true if it had to, for you to log. It reads the whole text, so call it
now and then, such as when the editor is idle. A character that Kakoune can't hold
([details](../kakoune-wasm/README.md#embedding)) is no difference.

If Kakoune can't be started for an editor, or fails later (which goes for all editors of the engine),
`onError(error, view)` is called once. The editor is a plain CodeMirror one by then: keys, input
methods, selections and cursors are CodeMirror's, and `kakouneModeField` is `""`. To go on, reconfigure
to `[]`, load a new engine, and use that; or put another key map in its place. Without `onError`,
`EditorView.exceptionSink` gets the error.

### Key handlers of your own

`onKey` gets each key press before Kakoune, in every mode and in prompts. Return true for a key
that you handled, and false (or nothing) for one that is Kakoune's. `"skip"` leaves a key to your
other key handlers and then to the browser, such as Ctrl-C, Ctrl-V and Ctrl-T on Windows and Linux.

```ts
kakouneWasm({
  engine,
  onKey: (event, view) =>
    event.key === "Enter" && view.state.field(kakouneModeField) === "insert" && continueList(view),
});
```

Kakoune takes most keys before your key bindings and those of other extensions. To let these
have some, run them from `onKey`:

```ts
import { completionStatus } from "@codemirror/autocomplete";
import { runScopeHandlers } from "@codemirror/view";

kakouneWasm({
  engine,
  onKey: (event, view) => {
    if (view.state.field(kakouneModeField) !== "insert") return false;
    // Your bindings for Shift-Enter and Backspace, and for Ctrl-n and Ctrl-p in a completion menu.
    const isTheirs = completionStatus(view.state) === "active"
      ? event.ctrlKey || ["ArrowUp", "ArrowDown", "Enter", "Tab", "Escape"].includes(event.key)
      : event.key === "Backspace" || (event.key === "Enter" && event.shiftKey);
    // False if nothing is bound to the key; Kakoune gets it then.
    return isTheirs && runScopeHandlers(view, event, "editor");
  },
});
```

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

Pasted text goes to Kakoune after the paste handlers of your own and of other extensions had it: one
that returns true, or calls `preventDefault()`, keeps it (for files and images, say). Dropped text is
CodeMirror's to insert, as without Kakoune.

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
| `--kak-selection` | `rgba(129, 162, 190, 0.3)` | selected text in the buffer |
| `--kak-cursor` / `--kak-cursor-secondary` | `rgba(197, 200, 198, 0.75)` / `rgba(129, 162, 190, 0.6)` | main and other cursors |
| `--kak-cursor-fg` | `inherit` | text under a cursor |
| `--kak-insert-cursor` | `currentColor` | cursors in insert mode |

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
