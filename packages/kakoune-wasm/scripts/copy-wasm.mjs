// Copy the Emscripten output (the default and the shell build) next to the
// compiled module loader in dist/.
// The binaries are optional for type-only builds (CI jobs without Emscripten);
// `prepublishOnly` runs this with --require so a package is never published without them.
import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import process from "node:process";

const require = process.argv.includes("--require");
const builds = ["wasm", "wasm-shell"];
const missing = builds.flatMap((dir) => ["kak.mjs", "kak.wasm"].map((f) => `src/${dir}/${f}`)).filter((f) => !existsSync(f));
for (const dir of builds) {
  mkdirSync(`dist/${dir}`, { recursive: true });
  copyFileSync(`src/${dir}/kak.d.mts`, `dist/${dir}/kak.d.mts`);
}
if (missing.length) {
  const msg = `kakoune-wasm: ${missing.join(", ")} missing; run \`pnpm --filter kakoune-wasm build:wasm\` (needs Emscripten).`;
  if (require) throw new Error(msg);
  console.warn(`warning: ${msg} Only types were built.`);
} else {
  for (const dir of builds) for (const f of ["kak.mjs", "kak.wasm"]) copyFileSync(`src/${dir}/${f}`, `dist/${dir}/${f}`);
}
