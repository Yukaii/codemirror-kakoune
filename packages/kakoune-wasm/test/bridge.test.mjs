// End-to-end tests of the embedding bridge against the real wasm build.
// Run `pnpm build` first (tests import dist/).
import { test } from "node:test";
import assert from "node:assert/strict";
import { KakouneEngine } from "../dist/index.js";

const engine = await KakouneEngine.load({ print: () => {}, printErr: () => {} });
const flush = () => new Promise((r) => setTimeout(r, 0));

/**
 * Minimal host document: a string kept in sync by applying the line changes
 * exactly like a host editor would (host text = Kakoune text minus the final "\n").
 */
function mirror(text) {
  const host = { text, mode: undefined, selections: undefined, ui: [] };
  host.session = engine.open({
    text,
    onEvent(e) {
      if (e.changes) host.text = applyLineChanges(host.text, e.changes);
      if (e.selections) host.selections = e.selections;
      if (e.mode) host.mode = e.mode;
      if (e.ui) host.ui.push(e.ui);
    },
  });
  return host;
}

function applyLineChanges(text, changes) {
  // Work on the Kakoune view of the text, where every line ends with "\n".
  const lines = (text + "\n").split(/(?<=\n)/);
  // Changes are in old-document coordinates and sorted: apply from the end.
  for (const [line, removed, inserted] of [...changes].reverse())
    lines.splice(line, removed, ...inserted.split(/(?<=\n)/).filter(Boolean));
  return lines.join("").slice(0, -1);
}

async function kakText(host) {
  host.session.exec("write -force /tmp/bridge-out.txt");
  await flush();
  return engine.module.FS.readFile("/tmp/bridge-out.txt", { encoding: "utf8" }).slice(0, -1);
}

test("initial state reports normal mode and a selection at the start", async () => {
  const h = mirror("hello\nworld");
  await flush();
  assert.equal(h.mode, "normal");
  assert.deepEqual(h.selections, { main: 0, ranges: [[0, 0, 0, 0]] });
  h.session.close();
});

test("edits made with keys are mirrored line by line", async () => {
  const h = mirror("one\ntwo\nthree\n");
  h.session.keys("x", "d"); // delete first line
  await flush();
  assert.equal(h.text, "two\nthree\n");
  h.session.keys("%", "s", "t", "<ret>", "c", "T", "<esc>"); // multi-selection change
  await flush();
  assert.equal(h.text, "Two\nThree\n");
  h.session.keys("g", "e", "o", "f", "o", "u", "r", "<esc>"); // open line after the last
  await flush();
  assert.equal(h.text, await kakText(h));
  h.session.keys("u", "u", "u");
  await flush();
  assert.equal(h.text, "one\ntwo\nthree\n");
  assert.equal(h.text, await kakText(h));
  h.session.close();
});

test("deleting the last lines keeps the trailing newline rule", async () => {
  const h = mirror("a\nb\nc");
  h.session.keys("g", "e", "x", "d"); // delete last line
  await flush();
  assert.equal(h.text, await kakText(h));
  h.session.keys("%", "d"); // delete everything
  await flush();
  assert.equal(h.text, await kakText(h));
  assert.equal(h.text, "");
  h.session.close();
});

test("columns are UTF-16 code units", async () => {
  const h = mirror("😀é😀x");
  h.session.keys("f", "x");
  await flush();
  // 😀 is 2 UTF-16 units, é is 1: x is at column 5.
  assert.deepEqual(h.selections.ranges, [[0, 0, 0, 5]]);
  h.session.close();
});

test("host edits are applied without being echoed back", async () => {
  const h = mirror("abc\ndef");
  await flush();
  h.text = "abXc\ndef"; // the host already applied this edit
  h.session.replace(0, 2, 0, 2, "X");
  await flush();
  // Had the change been echoed back, the mirror would now read "abXXc".
  assert.equal(h.text, "abXc\ndef");
  assert.equal(await kakText(h), "abXc\ndef");
  h.session.close();
});

test("host selections become Kakoune selections", async () => {
  const h = mirror("foo bar baz");
  h.session.select([[0, 4, 0, 6], [0, 8, 0, 10]], 1);
  h.session.keys("c", "Q", "<esc>");
  await flush();
  assert.equal(h.text, "foo Q Q");
  assert.equal(h.selections.ranges.length, 2);
  h.session.close();
});

test("prompts and autoinfo arrive as UI messages", async () => {
  const h = mirror("x");
  h.session.keys(":", "e", "c", "h", "o");
  await flush();
  assert.equal(h.mode, "prompt");
  const status = h.ui.filter((m) => m.method === "draw_status").at(-1);
  assert.equal(status.params[0].map((a) => a.contents).join(""), ":");
  // Kakoune pads the prompt with a cell for the cursor.
  assert.equal(status.params[1].map((a) => a.contents).join("").trimEnd(), "echo");
  h.session.keys("<esc>");
  await flush();
  assert.equal(h.mode, "normal");
  h.session.close();
});

test("sessions share registers like kak clients", async () => {
  const a = mirror("shared");
  const b = mirror("");
  a.session.keys("x", "y");
  b.session.keys("P");
  await flush();
  assert.equal(b.text, "shared\n");
  a.session.close();
  b.session.close();
});

test(":q closes only that session", async () => {
  const a = mirror("a");
  let exited;
  const b = engine.open({ text: "b", onEvent: (e) => { if (e.exit !== undefined) exited = e.exit; } });
  b.keys(":", "q", "<ret>");
  await flush();
  assert.equal(exited, 0);
  assert.equal(b.isClosed, true);
  a.session.keys("i", "!", "<esc>");
  await flush();
  assert.equal(a.text, "!a");
  a.session.close();
});
