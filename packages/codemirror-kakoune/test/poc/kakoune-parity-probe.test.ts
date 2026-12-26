import probeHelpers from "../../../../scripts/kakoune-parity-probe-helpers.cjs";
import { runKakouneFixture } from "./run-kakoune-fixture";

const { parseParityProgress, renderParityProgress, selectNextProbeFixture, promoteParityFixture, findPromotableFixture } = probeHelpers;

describe("kakoune parity probe helpers", () => {
  it("parses the progress doc into supported and red fixtures", () => {
    const parsed = parseParityProgress(`
# Kakoune Parity Progress

## Verified Supported
- open-above
- delete

## Still Red
- replace
- redo
`);

    expect(parsed.supported).toEqual(["open-above", "delete"]);
    expect(parsed.red).toEqual(["replace", "redo"]);
  });

  it("selects the first red fixture that is not already supported", () => {
    const candidate = selectNextProbeFixture({
      supported: ["open-above", "delete"],
      red: ["delete", "replace", "redo"]
    });

    expect(candidate).toBe("replace");
  });

  it("promotes a fixture by moving it out of red and into supported", () => {
    const updated = promoteParityFixture({
      supported: ["open-above"],
      red: ["replace", "redo", "replace"]
    }, "replace");

    expect(updated).toEqual({
      supported: ["open-above", "replace"],
      red: ["redo"]
    });

    expect(renderParityProgress(updated)).toContain("- replace");
  });

  it("finds the first promotable fixture by probing candidates in order", async () => {
    const candidate = await findPromotableFixture(
      {
        supported: ["open-above"],
        red: ["replace", "redo", "delete"]
      },
      async (name: string) => name === "redo"
    );

    expect(candidate).toBe("redo");
  });

  it("seeds the initial selection from input markers", () => {
    const result = runKakouneFixture({ in: "%(foo)", cmd: "" });

    expect(result.doc).toBe("foo");
    expect(result.selectionRanges).toEqual([{ anchor: 0, head: 3 }]);
  });

  it("supports replace-char against the fixture runner", () => {
    const result = runKakouneFixture({ in: "a", cmd: "rb" });

    expect(result.doc).toBe("b");
  });

  it("inserts the yank register in insert mode", () => {
    const result = runKakouneFixture({ in: "%(foo)", cmd: "ya<c-r>\"" });

    expect(result.doc).toBe("foofoo");
  });

  it("pastes after the cursor after a delete", () => {
    const result = runKakouneFixture({ in: "-foo%(bar)-", cmd: "dp" });

    expect(result.doc).toBe("-foo-bar");
  });

  it("jumps forward through the jump list", () => {
    const result = runKakouneFixture({ in: "%(foo)\nbar\nqux", cmd: "gj\n/bar<ret>\n/qux<ret>\n<c-o><c-o><c-o>\n<c-i><c-i><c-i>\naend<esc>" });

    expect(result.doc).toBe("foo\nbar\nquxend");
  });

  it("restores a dirty middle jump entry", () => {
    const result = runKakouneFixture({ in: "%(foo)\nbar\nqux", cmd: "gj\n/bar<ret>\n/qux<ret>\n<c-o>\nh\n<c-o>\naend<esc>" });

    expect(result.doc).toBe("foo\nbarend\nqux");
  });

  it("duplicates selections before insert mode", () => {
    const result = runKakouneFixture({ in: "%(f) %(b) %(t)", cmd: "++ao<esc>" });

    expect(result.doc).toBe("fooo booo tooo");
  });

  it("moves j without extending the selection", () => {
    const result = runKakouneFixture({ in: "foo\n%()\nbar", cmd: "j" });

    expect(result.selectionRanges).toEqual([{ anchor: 5, head: 5 }]);
  });

  it("pastes before a selection", () => {
    const result = runKakouneFixture({ in: "-foo-%(bar)", cmd: "dhP" });

    expect(result.doc).toBe("-foobar-");
  });

  it("pastes before multiple selections", () => {
    const result = runKakouneFixture({ in: "foobar", cmd: "xSo<ret>dP" });

    expect(result.doc).toBe("foobar");
  });

  it("reports split-selection state for the multi-selection paste path", () => {
    const result = runKakouneFixture({ in: "foobar", cmd: "xSo<ret>" });

    expect(result.selectionRanges).toEqual([
      { anchor: 0, head: 1 },
      { anchor: 3, head: 6 }
    ]);
  });

  it("reports the doc after delete in the multi-selection paste path", () => {
    const result = runKakouneFixture({ in: "foobar", cmd: "xSo<ret>d" });

    expect(result.doc).toBe("oo");
  });

  it("pastes all after multiple selections", () => {
    const result = runKakouneFixture({ in: "-%(foo)-%(bar)-%(baz)-", cmd: "y<a-p>" });

    expect(result.doc).toBe("-foofoobarbaz-barfoobarbaz-bazfoobarbaz-");
  });

  it("pastes all before multiple selections", () => {
    const result = runKakouneFixture({ in: "-%(foo)-%(bar)-%(baz)-", cmd: "y<a-P>" });

    expect(result.doc).toBe("-foobarbazfoo-foobarbazbar-foobarbazbaz-");
  });

  it("replaces multiple selections with all pasted content", () => {
    const result = runKakouneFixture({ in: "-%(foo)-%(bar)-%(baz)-", cmd: "y<a-R>" });

    expect(result.doc).toBe("-foobarbaz-foobarbaz-foobarbaz-");
  });

  it("replaces insert mode selections", () => {
    const result = runKakouneFixture({ in: "%(word1)%(word2)%(word3)%(word4)", cmd: "cthis was <c-r>\" <esc>" });

    expect(result.doc).toBe("this was word1 this was word2 this was word3 this was word4 ");
  });

  it("handles single selection change without reversing typed text", () => {
    const result = runKakouneFixture({ in: "c’est %(difficile).", cmd: "cfacile" });

    expect(result.doc).toBe("c’est facile.");
  });

  it("rotates selections content", () => {
    const result = runKakouneFixture({ in: "%(foo) %(bar) %(baz)", cmd: "<a-)>" });

    expect(result.doc).toBe("baz foo bar");
  });

  it("converts tabs to spaces and spaces to tabs", () => {
    const spaces = runKakouneFixture({ in: "void main()\n{\n\tfoo();\n}", cmd: "%@" });
    expect(spaces.doc).toBe("void main()\n{\n        foo();\n}");

    const tabs = runKakouneFixture({ in: "void main()\n{\n        foo();\n}", cmd: "%<a-@>" });
    expect(tabs.doc).toBe("void main()\n{\n\tfoo();\n}");
  });

  it("indents and deindents selected lines", () => {
    const deindented = runKakouneFixture({ in: "    foo", cmd: "<" });
    expect(deindented.doc).toBe("foo");

    const indented = runKakouneFixture({ in: "    %(foo)", cmd: "<" });
    expect(indented.doc).toBe("foo");
  });

  it("trims whitespace from selections", () => {
    const result = runKakouneFixture({ in: "line 1\n  line 2\n    line 3", cmd: "%<a-s>_<a-)>" });
    expect(result.doc).toBe("line 3\n  line 1\n    line 2");
  });

  it("aligns selections with spaces and tabs", () => {
    const spaces = runKakouneFixture({ in: "a %(a)\nbb %(b)b\nccc %(c)cc", cmd: "&" });
    expect(spaces.doc).toBe("a   a\nbb  bb\nccc ccc");

    const tabs = runKakouneFixture({ in: "\t\t\t\tif (%(v)alid)\n\t\t\t\t%(x)", cmd: "&" });
    expect(tabs.doc).toBe("\t\t\t\tif (valid)\n\t\t\t\t\tx");
  });

  it("replaces lines with yanked text across split selections and handles undo", () => {
    const replaced = runKakouneFixture({ in: "line 1\nline 2\nline 3\nline 4", cmd: "ey%<a-s>R" });
    expect(replaced.doc).toBe("linelinelineline");

    const undone = runKakouneFixture({ in: "line 1\nline 2\nline 3\nline 4", cmd: "ey%<a-s>RuU" });
    expect(undone.doc).toBe("linelinelineline");
  });

  it("supports user modes with lock and single-use execution", () => {
    const lock = runKakouneFixture({
      rc: "declare-user-mode foo\nmap global foo f d\nmap global normal <a-,> ':enter-user-mode -lock foo<ret>'",
      in: "123delete",
      cmd: "<a-,>fff<esc>f"
    });
    expect(lock.doc).toBe("delete");

    const once = runKakouneFixture({
      rc: "declare-user-mode foo\nmap global foo f 'wchello from foo<esc>'\nmap global normal <a-,> ':enter-user-mode foo<ret>'",
      in: "bar",
      cmd: "<a-,>ff"
    });
    expect(once.doc).toBe("hello from foo");
  });

  it("records and replays macros via Q and q", () => {
    const recorded = runKakouneFixture({
      cmd: "Qimawww<esc>Q%c<c-r>@"
    });
    expect(recorded.doc).toBe("imawww<esc>");

    const replayed = runKakouneFixture({
      rc: "reg @ imawww",
      cmd: "q"
    });
    expect(replayed.doc).toBe("mawww");
  });

  it("pipes selection through external commands and registers", () => {
    const piped = runKakouneFixture({
      in: "%(foo)",
      cmd: "|sed s/foo/bar/<ret>"
    });
    expect(piped.doc).toBe("bar");

    const pipedReg = runKakouneFixture({
      in: "%(foo)",
      rc: "set-register a 'sed s/foo/bar/'",
      cmd: '"a|<ret>'
    });
    expect(pipedReg.doc).toBe("bar");

    const replacesLines = runKakouneFixture({
      in: "a\nb",
      cmd: "%|printf '\\n\\n'<ret>"
    });
    expect(replacesLines.doc).toBe("\n\n");
  });

  it("handles selection undo and redo (<a-u> / <a-U>)", () => {
    const undoRes = runKakouneFixture({
      in: "1\n2\n3\n4",
      cmd: "j2j<a-u><a-u>ihere<esc>"
    });
    expect(undoRes.doc).toBe("here1\n2\n3\n4");

    const redoRes = runKakouneFixture({
      in: "1\n2\n3\n4",
      cmd: "2jj<a-u><a-u><a-U>ihere<esc>"
    });
    expect(redoRes.doc).toBe("1\n2\nhere3\n4");

    const foldRes = runKakouneFixture({
      in: "1\n2\n3\n4",
      cmd: "gjgkxd<a-u>ihere<esc>"
    });
    expect(foldRes.doc).toBe("2\n3\nhere4");
  });

  it("deletes full lines including newline with xd", () => {
    const res = runKakouneFixture({
      in: "line 1\nline 2\nline 3",
      cmd: "xd"
    });
    expect(res.doc).toBe("line 2\nline 3");

    const middle = runKakouneFixture({
      in: "line 1\nline 2\nline 3",
      cmd: "jxd"
    });
    expect(middle.doc).toBe("line 1\nline 3");

    const last = runKakouneFixture({
      in: "line 1\nline 2\nline 3",
      cmd: "jjxd"
    });
    expect(last.doc).toBe("line 1\nline 2");

    const singleLine = runKakouneFixture({
      in: "only line",
      cmd: "xd"
    });
    expect(singleLine.doc).toBe("");
  });

  it("supports character find and extend motions (f, t, F, T, <a-f>, <a-t>, <a-F>, <a-T>)", () => {
    // f - inclusive forward select; i inserts before the selection
    const fRes = runKakouneFixture({
      in: "hello world",
      cmd: "foidone<esc>"
    });
    expect(fRes.doc).toBe("donehello world");

    // t - exclusive forward select (stops before 'o', at second 'l')
    const tRes = runKakouneFixture({
      in: "hello world",
      cmd: "toidone<esc>"
    });
    expect(tRes.doc).toBe("donehello world");

    // F - inclusive forward extend
    const fExtend = runKakouneFixture({
      in: "abc def ghi",
      cmd: "wFi"
    });
    expect(fExtend.selectionRanges).toEqual([{ anchor: 0, head: 11 }]);

    // T - exclusive forward extend
    const tExtend = runKakouneFixture({
      in: "abc def ghi",
      cmd: "wTh"
    });
    expect(tExtend.selectionRanges).toEqual([{ anchor: 0, head: 9 }]);

    // <a-f> - inclusive backward select
    const afRes = runKakouneFixture({
      in: "hello world",
      cmd: "ll<a-f>e"
    });
    expect(afRes.selectionRanges).toEqual([{ anchor: 3, head: 1 }]);

    // <a-t> - exclusive backward select
    const atRes = runKakouneFixture({
      in: "hello world",
      cmd: "lll<a-t>h"
    });
    expect(atRes.selectionRanges).toEqual([{ anchor: 4, head: 1 }]);

    // <a-F> - inclusive backward extend
    const afExtend = runKakouneFixture({
      in: "hello world",
      cmd: "lll<a-F>h"
    });
    expect(afExtend.selectionRanges).toEqual([{ anchor: 4, head: 0 }]);
  });

  it("repeats last character find and object select via <a-.>", () => {
    // Repeat find character across lines (matching Kakoune repeat-find-char fixture)
    const findRepeat = runKakouneFixture({
      in: "this is the first line\nthis is the second line",
      cmd: "fl<a-.>"
    });
    // First 'l' is at 18 (1.19), second 'l' is at 42 (2.20) and selected
    expect(findRepeat.selectionRanges).toEqual([{ anchor: 18, head: 43 }]);

    // Repeat paragraph selection (matching Kakoune repeat-end-paragraph fixture)
    const paraRepeat = runKakouneFixture({
      in: "this is\nthe first\nparagraph\n\nthis is the\nsecond one",
      cmd: "]p<a-.>"
    });
    expect(paraRepeat.selectionRanges).toEqual([{ anchor: 51, head: 51 }]);
  });

  it("handles empty inner objects and emits no selections remaining error", () => {
    const bracesResult = runKakouneFixture({
      in: "%({)} {%({)}} {%(}) {{%(})}",
      cmd: "<a-i>{"
    });
    expect(bracesResult.error).toBe("'exec': no selections remaining");

    const quotesResult = runKakouneFixture({
      in: "\"\"",
      cmd: "<a-i>{"
    });
    expect(quotesResult.error).toBe("'exec': no selections remaining");
  });

  it("replays complex insert with temporary normal mode (<a-;>) and navigation", () => {
    const result = runKakouneFixture({
      in: "word word",
      cmd: "i(<a-;>e<right>)<esc>fw;."
    });
    expect(result.doc).toBe("(word) (word)");
  });

  it("replays insert with executed commands via :execute-keys", () => {
    const result = runKakouneFixture({
      cmd: "i<a-;>:execute-keys foo<ret><esc>."
    });
    expect(result.doc).toBe("foofoo");
  });

  it("validates face description syntax in :face commands", () => {
    const attrResult = runKakouneFixture({
      cmd: ":face global Default default,default+<ret>"
    });
    expect(attrResult.error).toBe(
      "'exec': 1:1: 'face': invalid face description, expected [<fg>][,<bg>[,<underline>]][+<attr>][@base] or just [base]"
    );

    const bgResult = runKakouneFixture({
      cmd: ":face global Default default,<ret>"
    });
    expect(bgResult.error).toBe(
      "'exec': 1:1: 'face': invalid face description, expected [<fg>][,<bg>[,<underline>]][+<attr>][@base] or just [base]"
    );
  });
});
