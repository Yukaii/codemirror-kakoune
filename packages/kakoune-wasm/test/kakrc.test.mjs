// Tests of the kakrc import against the real wasm build (run `pnpm build` first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { KakouneEngine, checkKakrc, splitKakrc } from "../dist/index.js";

const quiet = { print: () => {}, printErr: () => {} };
const lines = (units) => units.map((u) => [u.startLine, u.endLine]);

test("splitKakrc: one unit per command, multi-line blocks stay whole", () => {
  const text = [
    "# a comment",                                  // 1
    "set-option global tabstop 4",                  // 2
    "",                                             // 3
    "hook global WinCreate .* %{",                  // 4
    "    add-highlighter window/ number-lines",     // 5
    "}",                                            // 6
    "map global normal <a-x> x; map global user y Y", // 7
    "define-command hi %{",                         // 8
    "    # } braces count even in comments",        // 9
    "}",                                            // 10
  ].join("\n");
  // Like Kakoune, braces inside %{} are counted regardless of comments, so the
  // "}" on line 9 ends the command and line 10 is a (broken) command of its own.
  assert.deepEqual(lines(splitKakrc(text)), [[2, 2], [4, 6], [7, 7], [8, 9], [10, 10]]);
});

test("splitKakrc: quoting rules", () => {
  const text = [
    "echo 'it''s; fine'",          // doubled quote is literal, ; is quoted
    "echo \"a",                    // multi-line double-quoted string
    "b\"",
    "echo %|x;y|",                 // non-nesting delimiter
    "echo a\\;b",                  // escaped separator
    "echo one \\",                 // line continuation
    "  two",
    "echo %{ nested { braces } }",
  ].join("\n");
  assert.deepEqual(lines(splitKakrc(text)), [[1, 1], [2, 3], [4, 4], [5, 5], [6, 7], [8, 8]]);
});

test("checkKakrc: keeps what works, comments out the rest with a reason", async () => {
  const kakrc = [
    "set-option global tabstop 4",
    "evaluate-commands %sh{ echo 'set global indentwidth 2' }",
    "plug \"andreyorst/plug.kak\"",
    "colorscheme gruvbox-dark",
    "map global normal <c-w> :quit<ret>",
    "add-highlighter global/ show-matching",
  ].join("\n");
  const report = await checkKakrc(kakrc);
  assert.deepEqual(report.units.map((u) => u.status), ["ok", "needs-shell", "failed", "ok", "ok", "ok"]);
  assert.deepEqual(report.counts, { "ok": 4, "needs-shell": 1, "failed": 1 });
  assert.match(report.units[2].error, /^line 3:\d+: .*plug/);
  assert.match(report.units[4].warnings[0], /<c-w>/);
  assert.equal(report.kakrc, [
    "set-option global tabstop 4",
    "# [web: needs a shell]",
    "# evaluate-commands %sh{ echo 'set global indentwidth 2' }",
    `# [web: failed: ${report.units[2].error}]`,
    "# plug \"andreyorst/plug.kak\"",
    "colorscheme gruvbox-dark",
    "map global normal <c-w> :quit<ret>",
    "add-highlighter global/ show-matching",
  ].join("\n"));
});

test("checkKakrc: a failure doesn't stop later commands", async () => {
  const report = await checkKakrc("no-such-command\nset-option global tabstop 3\n");
  assert.deepEqual(report.units.map((u) => u.status), ["failed", "ok"]);
});

test("the checked kakrc loads as the user kakrc", async () => {
  const { kakrc } = await checkKakrc("set-option global tabstop 3\nplug foo\nset-option global indentwidth 7\n");
  const engine = await KakouneEngine.load({ ...quiet, kakrc: true, userKakrc: kakrc });
  const session = engine.open({ text: "", onEvent: () => {} });
  await session.exec("echo -to-file /tmp/opts %opt{tabstop} %opt{indentwidth}");
  assert.equal(engine.module.FS.readFile("/tmp/opts", { encoding: "utf8" }), "3 7");
  engine.dispose();
});
