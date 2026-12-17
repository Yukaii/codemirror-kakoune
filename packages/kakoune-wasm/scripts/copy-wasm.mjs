// Copy the Emscripten output next to the compiled module loader in dist/.
// The binary is optional for type-only builds (CI jobs without Emscripten);
// `prepublishOnly` runs this with --require so a package is never published without it.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import process from "node:process";

const require = process.argv.includes("--require");
mkdirSync("dist/wasm", { recursive: true });
copyFileSync("src/wasm/kak.d.mts", "dist/wasm/kak.d.mts");
const missing = ["kak.mjs", "kak.wasm"].filter((f) => !existsSync(`src/wasm/${f}`));
if (missing.length) {
  const msg = `kakoune-wasm: src/wasm/${missing.join(", ")} missing; run \`pnpm --filter kakoune-wasm build:wasm\` (needs Emscripten).`;
  if (require) throw new Error(msg);
  console.warn(`warning: ${msg} Only types were built.`);
} else {
  for (const f of ["kak.mjs", "kak.wasm"]) copyFileSync(`src/wasm/${f}`, `dist/wasm/${f}`);
}
