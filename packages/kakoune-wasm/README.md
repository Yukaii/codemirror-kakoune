# kakoune-wasm

Upstream [Kakoune](https://github.com/mawww/kakoune), the real C++ editor,
compiled to WebAssembly with Emscripten, plus an API to embed it in a host
editor. [`codemirror-kakoune/wasm`](../codemirror-kakoune#real-kakoune-webassembly)
uses it to drive CodeMirror 6; [`apps/kakoune-wasm`](../../apps/kakoune-wasm) runs
Kakoune's own terminal-style UI in a page.

```bash
brew install emscripten                  # or emsdk 7.0.1 (what CI pins)
pnpm --filter kakoune-wasm build:wasm    # clone pinned Kakoune, patch, compile -> src/wasm/kak.{mjs,wasm}
pnpm --filter kakoune-wasm test          # bridge tests against the real binary
pnpm dev:kakoune                         # standalone app
```

## Embedding

```ts
import { KakouneEngine } from "kakoune-wasm";

const engine = await KakouneEngine.load();  // one headless Kakoune server
const session = engine.open({                // one client + scratch buffer per editor
  text: "hello world",
  onEvent(e) {
    // e.changes:    [[line, removedLines, "replacement lines\n"], ...]
    // e.selections: { main, ranges: [[anchorLine, anchorCol, cursorLine, cursorCol], ...] } (inclusive, UTF-16)
    // e.mode:       "normal" | "insert" | "prompt" | ...
    // e.ui:         status line / menu / info box messages (Kakoune's JSON UI, minus draw)
  },
});
session.keys("w", "c", "Kakoune", "<esc>");
session.replace(0, 0, 0, 0, "edit made by the host ");  // host edits flow back in
session.select([[0, 0, 0, 4]]);
session.exec("set-option buffer tabstop 2");
```

Sessions share registers, options and hooks, like `kak -c` clients of one server.

## Your kakrc

`KakouneEngine.load({ kakrc: true })` sources the bundled kakrc (filetypes, colorschemes,
the standard commands), then `~/.config/kak/kakrc`. Pass that file's contents as
`userKakrc`, e.g. from `localStorage`.

A desktop kakrc rarely works as is: every `%sh{}` fails, and `source` stops at the first
failing command, so one plugin line hides everything after it. `checkKakrc` tries each
command on its own in a throwaway engine and comments out the ones that can't work here:

```ts
import { KakouneEngine, checkKakrc } from "kakoune-wasm";

const report = await checkKakrc(pastedKakrc);
report.counts;  // { ok: 12, "needs-shell": 3, failed: 1 }
report.units;   // per command: lines, status, Kakoune's error, warnings (e.g. browser-reserved keys)
report.kakrc;   // the input with failing commands commented out, with the reason
localStorage.setItem("kakrc", report.kakrc);

const engine = await KakouneEngine.load({ kakrc: true, userKakrc: localStorage.getItem("kakrc") ?? "" });
```

`openKakrcDialog({ initial, onSave })` is a ready-made dialog (paste, check, review, save)
built on it; the playground and the standalone app use it. Commands inside hooks and
command bodies only run later, so they aren't checked.

## How it works

| Piece | What it does |
| :--- | :--- |
| `scripts/build-wasm.sh` | Clones `mawww/kakoune` at a pinned commit (`KAK_REV`), applies the patch, compiles with `em++ -fwasm-exceptions`, embeds the runtime at `/kak/share/kak`. |
| `patches/kakoune-wasm.patch` | All upstream changes, each behind `#ifdef __EMSCRIPTEN__` (see below). |
| `wasm/kakrc` | Replaces the stock kakrc, which needs `%sh{}` to find colorschemes and autoload scripts. |
| `scripts/prerender-sh.py` | Runs the colorschemes' `%sh{}` palette templates at build time so they load without a shell. |
| `src/engine.ts` | `KakouneEngine` / `KakouneSession`: the embedding API over the bridge exports. |
| `src/module.ts` | Loads the Emscripten module (`loadKakouneModule`) for custom hosts. |
| `src/kakrc.ts`, `src/kakrc-dialog.ts` | `checkKakrc` (a splitter mirroring Kakoune's command parser, then per-command checks) and the import dialog. |
| `src/keys.ts`, `src/faces.ts` | DOM key events to Kakoune key names (`<a-s>`, `<lt>`, ...); Kakoune faces to CSS. |

What the patch changes:

- **Main loop.** `run_server()` normally keeps every manager singleton on its stack and
  blocks in `pselect()`. In the browser those live in a heap-allocated `WasmServer`,
  `run_server()` returns after start up, and the loop body is exported as `kak_tick()`.
  JS calls it after input and when Kakoune's next timer is due. This avoids Asyncify,
  which cannot unwind through C++ exceptions, and needs no threads or COOP/COEP headers.
- **JSON UI I/O.** Output goes to `Module.onKakouneMessage` instead of fd 1; input is pushed
  with the exported `kak_send()` instead of being read from fd 0.
- **No shell.** `ShellManager::eval/spawn` throw a normal Kakoune error, so `try %{...}` in
  scripts behaves. The session socket server is disabled.
- **Embedding bridge** (`src/wasm_bridge.cc`, new). A `BridgeUI` client per session that
  forwards everything but `draw`, and a flush after each tick reporting buffer changes
  (via `compute_line_modifications`), selections and mode. Exports `kak_bridge_*`.
- Two small portability fixes (`<cstdlib>`, executable path).

## Limitations

- No `fork()`/`exec()`: `%sh{}`, `|`, `!`, `$`, `:grep`, `:make`, `:git`, `:doc` and LSP
  integrations cannot work.
- Browsers reserve some chords (`<c-w>`, `<c-t>`, `<c-n>`).
- Single client: no `kak -c` / `:new`.

## Changing the patch

Edit the sources in `.kakoune/` directly, then save them with `scripts/update-patch.sh`
(it stages new files too). The build refuses to run over unsaved edits in `.kakoune/`.
To update Kakoune, change `KAK_REV`, fix up the hunks that no longer apply, and save.

## License

The build scripts, patch and TypeScript in this package are MIT licensed (see `LICENSE`).
The WebAssembly binary is compiled from [Kakoune](https://github.com/mawww/kakoune),
which its authors released into the public domain under the
[Unlicense](https://github.com/mawww/kakoune/blob/master/UNLICENSE).
