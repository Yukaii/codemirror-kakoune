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
    // e.input:      true if keys, pasted text or a command led to it: scroll to the cursor only then
    // e.ui:         status line / menu / info box messages (Kakoune's JSON UI, minus draw)
  },
});
session.keys("w", "c", "Kakoune", "<esc>");
session.replace(0, 0, 0, 0, "edit made by the host ");  // host edits flow back in
session.select([[0, 0, 0, 4]]);
session.exec("set-option buffer tabstop 2");
await session.text();                        // what Kakoune has, to check it against the host's text
```

Sessions share registers, options and hooks, like `kak -c` clients of one server. Keys, pasted text,
`exec()` and `text()` take effect in the order of the calls. `session.exec(command, { immediate: true })`
runs a setting of the host's own, such as an option, at once, and its events are not `input`. It must
not change the text.

Kakoune sends the events of all sessions together. If `onEvent` of one makes the host edit another
session's text (the same document in two editors, say), Kakoune may have changed that text already:
`session.pendingEvents` has the events still to come. Call `session.flush()` to get them before you
edit, or map the edit over their changes before `replace()`, and them over the edit. Both are
experimental and may change in a minor release. With a shell build, a call waits for those before it,
so Kakoune may change the text after you have read `pendingEvents` and before it gets your edit. The
events there have no `input` yet.

`onError(error)` is called once when an error ends the session: Kakoune could not open it, or it
failed (a WebAssembly trap, say), which ends all sessions and leaves the engine unusable. Load another
one then. The session is closed by that time, `session.error` has the error too, and nothing you call
on it does anything. This is the same in both builds. Without `onError`, `engine.open()` throws an
error that it knows at once, and others are logged. An error in a Kakoune command is none of these: it
is shown in the status line, and the promise of `exec()` resolves all the same. Neither is an
exception in one of your callbacks, which is logged and costs no other event.

`keyFromEvent(event, { text })` gives Kakoune's name for a key press. Say whether Kakoune takes text
(insert mode, prompts): Option on a Mac then types `[`, `|`, `@` and other characters that some
keyboards have only there, instead of being Alt. With `text: false`, Option with a dead key is Alt too.

Two more callbacks let the host own what Kakoune can't do for it:

- `onUndo(kind)`: normal mode `u`, `U`, `<c-k>` and `<c-j>` call it with `"undo"` or `"redo"`
  instead of using Kakoune's undo tree, where edits made with `session.replace` are too.
  A kakrc's own mappings of these keys have no effect.
- `onCommand({ name, force, args })`: gets `:w`, `:q`, `:e`, `:b`, `:db` and the like, which then do
  nothing in Kakoune, and keeps the session on its buffer. Return true for a command that you have
  done, or a Promise (or any thenable) of it, e.g. of a save; anything else, also undefined, is an error.
  Without it, `:q` ends the session and `:e` leaves it on a buffer the host doesn't see.

Errors are shown in the status line; `onUndo` returns false for one. After a command that was not
done, the rest of the command line is not run: `:w; q` doesn't quit without having saved.
`session.setOnUndo()` sets or removes `onUndo` later.

`onCommand` also gets commands reached through an alias (`alias global W write`, in a kakrc or
typed), a script or another buffer. The commands are replaced in the whole engine for this, once
the first session with `onCommand` is opened; sessions without it then show an error for them.
The exception are names with a `!`, which Kakoune doesn't let anyone replace. Typed as they are
(`:q!`), they work the same, but not through an alias of your own: point it to the plain name.
`alias global Q quit!` or `alias global bd delete-buffer!` end the session and then tell
`onCommand`, `alias global W write!` shows Kakoune's own error or writes to the in-memory
filesystem, and an alias to `kill!` stops the engine.

A session ends (`e.exit`) when its client quits or its buffer is deleted, from wherever that
happens. `kakouneWasm()` of the CodeMirror packages then opens a new one from the document.

Kakoune can't hold a NUL character or half of a surrogate pair. It gets a noncharacter
(U+FDD0 to U+FDEF) for each instead, which `session` turns back, so the host's text stays whole.
Of more than 31 different ones in one engine, the rest are U+FFFD in the lines that Kakoune changes.

## Your kakrc

`KakouneEngine.load({ kakrc: true })` sources the bundled kakrc (filetypes, colorschemes,
the standard commands), then `~/.config/kak/kakrc`. Pass that file's contents as
`userKakrc`, e.g. from `localStorage`.

Browsers send `<s-ret>` and `<c-h>`, which mean nothing to Kakoune where text is typed. They are
mapped to `<ret>` and `<backspace>` there, before `config` and `userKakrc`, which can map them to
something else.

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

## Shell commands (experimental)

There is no `fork()` in WebAssembly, so by default `%sh{}`, `|`, `!` and `$` fail with an
error. Pass a `shell` and Kakoune hands each command to it instead, for example a Linux VM
in the page such as [unkernel](https://unkernel.dev) (Linux compiled to WebAssembly):

```ts
import { KakouneEngine, shellFromExec, shellSupported } from "kakoune-wasm";
import { createKernel } from "unkernel/web";

if (shellSupported()) {
  const vm = await createKernel();  // busybox, no distro download
  const engine = await KakouneEngine.load({
    kakrc: true,
    shell: shellFromExec((file, args, opts) => vm.exec(file, args, opts)),
    shellBuild: () => import("kakoune-wasm/shell"),
  });
}
```

A shell is any `({ cmd, params, env, input }) => Promise<{ stdout, stderr, status }>`:
run `sh -c cmd sh ...params` with the `$kak_*` variables in `env` (`"name=value"`) and
`input` on stdin.

`shellBuild` loads a second build of Kakoune from its own entry point,
`kakoune-wasm/shell` (`dist/wasm-shell/`, another ~2.6 MB `kak.wasm`). Because the
main entry never imports it, a bundler leaves it out of apps that don't use a shell;
with the `import()` above it becomes a chunk that is only fetched when a shell is
used. Passing `shell` without `shellBuild` throws.

That build is made with
[JSPI](https://github.com/WebAssembly/js-promise-integration): `ShellManager::eval`
awaits the host's Promise and the WebAssembly stack is suspended meanwhile, so the rest of
Kakoune is unchanged. Consequences:

- It needs `WebAssembly.Suspending` (`shellSupported()`): Chrome/Edge 137+, Firefox 153+,
  Safari 27+, Node 24+.
- Any call into Kakoune can now suspend (a key can run a hook that runs a shell), so the
  engine queues calls and runs them in order. `session.exec()` and friends return Promises
  that resolve once Kakoune handled them.
- While a command runs, `engine.shellBusy` is true (`onShellBusy` reports changes). Keys are
  queued, but a host editor shouldn't change its document meanwhile: `kakouneWasm()` makes the
  CodeMirror editor read-only until it is done.
- `checkKakrc(text, { shell, shellBuild })` runs `%sh{}` lines instead of commenting them out.
- Plugins that talk back to Kakoune (`kak -p`, `$kak_command_fifo`) still can't: there is no
  session socket. `ShellManager::spawn` isn't supported.

## How it works

| Piece | What it does |
| :--- | :--- |
| `scripts/build-wasm.sh` | Clones `mawww/kakoune` at a pinned commit (`KAK_REV`), applies the patch, compiles with `em++ -fwasm-exceptions`, embeds the runtime at `/kak/share/kak`. Links twice: `src/wasm/` (no shell) and `src/wasm-shell/` (`-sJSPI`, only `shell_manager.cc` differs). |
| `patches/kakoune-wasm.patch` | All upstream changes, each behind `#ifdef __EMSCRIPTEN__` (see below). |
| `wasm/kakrc` | Replaces the stock kakrc, which needs `%sh{}` to find colorschemes and autoload scripts. |
| `scripts/prerender-sh.py` | Runs the colorschemes' `%sh{}` palette templates at build time so they load without a shell. |
| `src/engine.ts` | `KakouneEngine` / `KakouneSession`: the embedding API over the bridge exports. |
| `src/host.ts` | `onUndo` and `onCommand`: mappings and commands that write to a device file of the in-memory filesystem. |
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
- **Shell.** `ShellManager::eval/spawn` throw a normal Kakoune error, so `try %{...}` in
  scripts behaves. In the shell build (`-DKAK_WASM_SHELL`), `eval` instead awaits
  `Module.kakShell` through an `EM_ASYNC_JS` import. The session socket server is disabled.
- **Embedding bridge** (`src/wasm_bridge.cc`, new). A `BridgeUI` client per session that
  forwards everything but `draw`, and a flush after each tick reporting buffer changes
  (via `compute_line_modifications`), selections and mode. Exports `kak_bridge_*`.
- Two small portability fixes (`<cstdlib>`, executable path).

## Limitations

- No `fork()`/`exec()`: `%sh{}`, `|`, `!`, `$`, `:grep`, `:make`, `:git`, `:doc` and LSP
  integrations cannot work, unless the host provides a shell (above); even then, nothing
  that needs the session socket.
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
[Unlicense](https://github.com/mawww/kakoune/blob/45992271e91a4ba7b1b1826953259327c782ff6c/UNLICENSE).

When shipping the JavaScript and WASM files, include [LICENSE](./LICENSE) and
[THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md) with them. Both builds
omit the Raku filetype script while the licensing of its
[credited source](https://github.com/hankache/raku.nanorc/blob/84627f31b1fe9e31ce9643012605281955740048/raku.nanorc#L5)
is unresolved. Other filetypes are unchanged.

The JSPI build calls a host-provided shell. The npm package ships neither a
Linux kernel nor BusyBox. Hosts that distribute a shell such as unkernel
must also account for its licenses and corresponding source.
