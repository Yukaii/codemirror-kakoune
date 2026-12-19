import { defineConfig } from "vite";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  base: process.env.GITHUB_ACTIONS ? "/codemirror-kakoune/cm5/" : "/",
  resolve: {
    alias: {
      "codemirror-kakoune-cm5": resolve(root, "../../packages/codemirror-kakoune-cm5/src"),
      "kakoune-core-js": resolve(root, "../../packages/kakoune-core/src"),
      // Before "kakoune-wasm", which would also match this subpath.
      "kakoune-wasm/shell": resolve(root, "../../packages/kakoune-wasm/src/shell.ts"),
      "kakoune-wasm": resolve(root, "../../packages/kakoune-wasm/src/index.ts")
    }
  },
  build: {
    // The WASM page awaits the engine at top level.
    target: "es2022",
    outDir: "dist",
    emptyOutDir: true,
    rollupOptions: {
      input: {
        main: resolve(root, "index.html"),
        wasm: resolve(root, "wasm/index.html")
      }
    }
  }
});
