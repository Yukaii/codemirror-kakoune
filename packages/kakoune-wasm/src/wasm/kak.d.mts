// Types for the Emscripten output of scripts/build-wasm.sh (kak.mjs + kak.wasm).
declare const createKakoune: (options?: object) => Promise<unknown>;
export default createKakoune;
