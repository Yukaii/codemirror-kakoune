// Imports every published entry point from plain Node ESM, as a host's test
// runner (Vitest, node --test) would. Bundlers accept extensionless relative
// imports; Node does not, so a missing ".js" in a dist file fails here.
//
// Run after `pnpm build:lib`. Each entry is imported from inside its own
// package, by its own name, so the package.json "exports" map is used too.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";

const packages = ["kakoune-core", "kakoune-wasm", "codemirror-kakoune", "codemirror-kakoune-cm5"];

let failed = 0;
for (const dir of packages) {
  const cwd = join(import.meta.dirname, "..", "packages", dir);
  const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
  for (const subpath of Object.keys(pkg.exports)) {
    const specifier = subpath === "." ? pkg.name : `${pkg.name}${subpath.slice(1)}`;
    try {
      execFileSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(specifier)})`], {
        cwd,
        stdio: ["ignore", "ignore", "pipe"],
      });
      console.log(`ok   ${specifier}`);
    } catch (error) {
      failed++;
      console.error(`FAIL ${specifier}\n${String(error.stderr ?? error).trim()}\n`);
    }
  }
}
// Declarations are not imported at runtime, so check their specifiers too:
// "./x" or "./x.ts" in a .d.ts breaks consumers that resolve like Node.
const specifier = /\b(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']*)["']/g;
for (const dir of packages) {
  const dist = join(import.meta.dirname, "..", "packages", dir, "dist");
  for (const file of readdirSync(dist, { recursive: true })) {
    if (!/\.(js|d\.ts)$/.test(file)) continue;
    for (const [, path] of readFileSync(join(dist, file), "utf8").matchAll(specifier)) {
      if (/\.(js|mjs|json)$/.test(path)) continue;
      failed++;
      console.error(`FAIL packages/${dir}/dist/${file}: "${path}" needs a .js extension`);
    }
  }
}

if (failed) {
  console.error(`${failed} problem(s) importing the built packages from Node ESM.`);
  process.exit(1);
}
