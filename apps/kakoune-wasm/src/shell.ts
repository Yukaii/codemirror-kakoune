// ?shell=1: shell commands run in a Linux VM in the page.
//
// unkernel (https://unkernel.dev) is the Linux kernel compiled to WebAssembly;
// without a distro it boots in ~70 ms into a busybox system. Kakoune's shell
// build hands each %sh{}, |, ! and $ to it, and JSPI suspends Kakoune until
// the VM's process exits.

import { shellFromExec, type KakouneShell } from "kakoune-wasm";

export async function loadShell(log: (msg: string) => void): Promise<KakouneShell> {
  const t0 = performance.now();
  const { createKernel } = await import("unkernel/web");
  const vm = await createKernel({ log: () => {} });
  log(`shell: busybox on Linux (unkernel, GPL-2.0), booted in ${Math.round(performance.now() - t0)} ms`);
  return shellFromExec((file, args, options) => vm.exec(file, args, { ...options, user: "root", cwd: "/root" }));
}
