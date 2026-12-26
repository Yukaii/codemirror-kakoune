import { KakouneKeyProcessor, KakounePromptController } from "kakoune-core-js";
import { buildKakouneBindings } from "../src/adapter/bindings";
import { TextareaAdapter } from "../src/adapter/textarea";

describe("pasting with the bindings for text fields", () => {
  it.each([
    ["xyjp", "one\ntwo\none\nthree\n"],
    ["xy;p", "one\none\ntwo\nthree\n"],
    ["xyjP", "one\none\ntwo\nthree\n"],
    ["wyp", "one\none\ntwo\nthree\n"],
    ["eyp", "oneone\ntwo\nthree\n"]
  ])("%s", (keys, expected) => {
    const element = document.createElement("textarea");
    element.value = "one\ntwo\nthree\n";
    document.body.appendChild(element);
    element.setSelectionRange(0, 0);
    const adapter = new TextareaAdapter(element);
    const processor = new KakouneKeyProcessor(buildKakouneBindings(new KakounePromptController()));
    for (const key of keys) processor.handle("select", key, adapter);
    expect(element.value).toBe(expected);
  });
});
