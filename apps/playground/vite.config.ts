import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  base: process.env.GITHUB_ACTIONS ? "/codemirror-kakoune/" : "/",
  resolve: {
    alias: {
      "codemirror-kakoune": resolve(root, "../../packages/codemirror-kakoune/src"),
      "codemirror-kakoune-cm5": resolve(root, "../../packages/codemirror-kakoune-cm5/src"),
      "kakoune-core-js": resolve(root, "../../packages/kakoune-core/src"),
      // Before "kakoune-wasm", which would also match this subpath.
      "kakoune-wasm/shell": resolve(root, "../../packages/kakoune-wasm/src/shell.ts"),
      "kakoune-wasm": resolve(root, "../../packages/kakoune-wasm/src/index.ts")
    }
  },
  // The engine awaits the wasm module at top level.
  build: {
    license: { fileName: "licenses/bundled.md" },
    target: "es2022",
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: resolve(root, "index.html"),
        cm5: resolve(root, "cm5/index.html"),
        wasm: resolve(root, "wasm/index.html")
      }
    }
  }
});
