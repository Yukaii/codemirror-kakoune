// The JSPI build of Kakoune, which runs %sh{}, |, ! and $ through a host
// shell. It is its own entry point so that apps without a shell don't bundle
// it (a second kak.mjs and kak.wasm). Load it lazily with the shell:
//
//   KakouneEngine.load({ shell, shellBuild: () => import("kakoune-wasm/shell") })

import createKakoune from "./wasm-shell/kak.mjs";

export default createKakoune;
