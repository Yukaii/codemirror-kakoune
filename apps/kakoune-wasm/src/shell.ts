// Experimental (?shell=1): shell commands run in a Linux VM in the page.
//
// unkernel (https://unkernel.dev) is the Linux kernel compiled to WebAssembly;
// without a distro it boots in ~70 ms into a busybox system. Kakoune's shell
// build hands each %sh{}, |, ! and $ to `run`, and JSPI suspends Kakoune
// until the VM's process exits.

import type { KakouneOptions, ShellRequest, ShellResult } from "./kakoune";

export function shellSupported(): boolean {
  return typeof (WebAssembly as { Suspending?: unknown }).Suspending === "function";
}

export async function loadShell(log: (msg: string) => void): Promise<NonNullable<KakouneOptions["shell"]>> {
  const t0 = performance.now();
  const [{ createKernel }, { default: factory }] = await Promise.all([
    import("unkernel/web"),
    import("kakoune-wasm-shell"),
  ]);
  const vm = await createKernel({ log: () => {} });
  log(`shell: busybox on Linux ${Math.round(performance.now() - t0)} ms`);

  return {
    factory: factory as (moduleArg: object) => Promise<unknown>,
    async run({ cmd, params, env, input }: ShellRequest): Promise<ShellResult> {
      const vars: Record<string, string> = {};
      for (const kv of env) {
        const eq = kv.indexOf("=");
        vars[kv.slice(0, eq)] = kv.slice(eq + 1);
      }
      // Like Kakoune's own `sh -c cmd sh params...`.
      const r = await vm.exec("sh", ["-c", cmd, "sh", ...params], { env: vars, input, user: "root", cwd: "/root" });
      return { stdout: String(r.stdout), stderr: String(r.stderr), status: r.exitCode ?? -1 };
    },
  };
}
