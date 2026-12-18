// Type-only builds may omit both binaries. "wasm" refreshes pre-notice
// builds and "prepack" requires both complete, current variants.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import process from "node:process";

const builds = ["wasm", "wasm-shell"];
function current(dir) {
  const binary = `src/${dir}/kak.wasm`;
  const glue = `src/${dir}/kak.mjs`;
  return existsSync(binary) && existsSync(glue)
    && !readFileSync(binary).includes("rc/filetype/raku.kak")
    && readFileSync(glue, "utf8").includes("The Emscripten Authors");
}

const ensure = process.argv.includes("--ensure");
if (ensure && !existsSync("THIRD-PARTY-NOTICES.md")) throw new Error("Missing THIRD-PARTY-NOTICES.md");
let ready = builds.every(current);
if (ensure && !ready) {
  execFileSync("./scripts/build-wasm.sh", { stdio: "inherit" });
  ready = builds.every(current);
}
if (!ready) {
  const msg = "kakoune-wasm: missing or stale WASM assets. Run `pnpm --filter kakoune-wasm wasm` (needs Emscripten).";
  if (ensure) throw new Error(msg);
  console.warn(`warning: ${msg} Only types were built.`);
}
for (const dir of builds) {
  mkdirSync(`dist/${dir}`, { recursive: true });
  copyFileSync(`src/${dir}/kak.d.mts`, `dist/${dir}/kak.d.mts`);
  for (const f of ["kak.mjs", "kak.wasm"]) {
    const dest = `dist/${dir}/${f}`;
    if (ready) copyFileSync(`src/${dir}/${f}`, dest);
    else rmSync(dest, { force: true });
  }
}
