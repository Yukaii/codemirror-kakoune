import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

const root = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
  base: process.env.GITHUB_ACTIONS ? "/codemirror-kakoune/kakoune/" : "/",
  resolve: {
    alias: {
      "kakoune-wasm": resolve(root, "../../packages/kakoune-wasm/src/index.ts"),
      // Experimental shell build (KAK_WASM_SHELL=1 scripts/build-wasm.sh), loaded with ?shell=1.
      "kakoune-wasm-shell": resolve(root, "../../packages/kakoune-wasm/src/wasm-shell/kak.mjs"),
    },
  },
  build: { outDir: "dist", emptyOutDir: true, target: "es2022" },
});
