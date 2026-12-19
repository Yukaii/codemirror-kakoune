import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  base: process.env.GITHUB_ACTIONS ? "/codemirror-kakoune/kakoune/" : "/",
  resolve: {
    alias: {
      // Before "kakoune-wasm", which would also match this subpath.
      "kakoune-wasm/shell": resolve(root, "../../packages/kakoune-wasm/src/shell.ts"),
      "kakoune-wasm": resolve(root, "../../packages/kakoune-wasm/src/index.ts"),
    },
  },
  build: {
    license: { fileName: "licenses/bundled.md" },
    outDir: "dist", emptyOutDir: true, target: "es2022"
  },
});
