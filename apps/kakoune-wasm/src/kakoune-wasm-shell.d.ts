// The experimental JSPI shell build (see vite.config.ts alias).
declare module "kakoune-wasm-shell" {
  const createKakoune: (moduleArg: object) => Promise<unknown>;
  export default createKakoune;
}
