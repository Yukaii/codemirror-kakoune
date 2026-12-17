# kakoune-wasm-app

Kakoune's own terminal-style UI in a web page: the standalone demo of
[`kakoune-wasm`](../../packages/kakoune-wasm). It runs `kak -ui json` and renders
the protocol into a character grid, with `$HOME` persisted in IndexedDB.

```bash
pnpm dev:kakoune   # builds the wasm first if needed (Emscripten required)
```
