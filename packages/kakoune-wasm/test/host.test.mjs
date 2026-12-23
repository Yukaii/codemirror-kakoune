// The host side of a session: undo, `:w` and friends (no C++ involved).
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { KakouneEngine } from "../dist/index.js";

const wait = () => new Promise((r) => setTimeout(r, 5));

let engine;
const load = async (options) => (engine = await KakouneEngine.load({ print() {}, printErr() {}, ...options }));
afterEach(() => engine.dispose());

function open(text, options = {}) {
  const host = { lines: (text + "\n").split(/(?<=\n)/), mode: "", status: "", exit: undefined };
  host.session = engine.open({
    text,
    name: "notes.md",
    ...options,
    onEvent(e) {
      for (const [line, removed, added] of [...(e.changes ?? [])].reverse())
        host.lines.splice(line, removed, ...added.split(/(?<=\n)/).filter(Boolean));
      if (e.mode) host.mode = e.mode;
      if (e.exit !== undefined) host.exit = e.exit;
      if (e.ui?.method === "draw_status") host.status = [...e.ui.params[0], ...e.ui.params[1]].map((a) => a.contents).join("");
    },
  });
  host.keys = async (keys) => {
    await host.session.keys(keys);
    await wait();
  };
  Object.defineProperty(host, "text", { get: () => host.lines.join("").slice(0, -1) });
  return host;
}

test("onUndo gets u and U, with their count, and Kakoune's undo tree is not used", async () => {
  await load();
  const calls = [];
  const host = open("one two", { onUndo: (kind) => void calls.push(kind) });
  await host.keys("d");
  for (const keys of ["u", "U", "3u", "<c-k>", "<c-j>"]) await host.keys(keys);
  assert.deepEqual(calls, ["undo", "redo", "undo", "undo", "undo", "undo", "redo"]);
  assert.equal(host.text, "ne two");
});

test("onUndo leaves u alone wherever it is not the undo key", async () => {
  await load();
  const calls = [];
  const host = open("a b u c u", { onUndo: (kind) => void calls.push(kind) });
  await host.keys("fu");
  await host.keys("ru");
  assert.equal(host.text, "uuuuu c u");
  await host.keys('"uy');
  await host.keys("/u<ret>");
  await host.keys(":echo u<ret>");
  await host.keys("iu<esc>");
  await host.keys("<a-u>");
  assert.deepEqual(calls, []);
  await host.keys("i<a-;>u");
  assert.deepEqual(calls, ["undo"]);
});

test("onUndo returning false reports that nothing is left", async () => {
  await load();
  const host = open("one", { onUndo: () => false });
  await host.keys("u");
  assert.equal(host.status, "nothing left to undo");
});

test("a kakrc can map other keys to the host's undo", async () => {
  await load({ config: "map global normal <c-r> ': kakoune-host redo<ret>'" });
  const calls = [];
  const host = open("one", { onUndo: (kind) => void calls.push(kind) });
  await host.keys("<c-r>");
  assert.deepEqual(calls, ["redo"]);
});

test("sessions of one engine have their own undo", async () => {
  await load();
  const calls = [];
  const a = open("a", { onUndo: () => void calls.push("a") });
  const b = open("b", { onUndo: () => void calls.push("b") });
  const own = open("one two");
  await a.keys("u");
  await b.keys("u");
  await own.keys("wd");
  await own.keys("u");
  assert.deepEqual(calls, ["a", "b"]);
  assert.equal(own.text, "one two");
});

test("onCommand gets the commands that write, leave or replace the buffer", async () => {
  await load();
  const calls = [];
  const host = open("one", { onCommand: (c) => void calls.push([c.name, c.force, ...c.args]) });
  for (const command of ["w", "write! 'it''s a file.md'", "w -force x", "wq", "q!", "kill", "e other.md", "b *debug*", "bn", "db", "waq"])
    await host.keys(`:${command}<ret>`);
  assert.deepEqual(calls, [
    ["write", false], ["write", true, "it's a file.md"], ["write", true, "-force", "x"],
    ["write", false], ["quit", false], ["quit", true], ["quit", false],
    ["edit", false, "other.md"], ["buffer", false, "*debug*"], ["buffer-next", false], ["delete-buffer", false],
    ["write", false], ["quit", false],
  ]);
  await host.keys("iX<esc>");
  assert.equal(host.text, "Xone");
  assert.equal(host.exit, undefined);
});

test("text typed right before :q is not lost, and a refused command is an error", async () => {
  await load();
  const calls = [];
  const host = open("one", { onCommand: (c) => (calls.push(c.name), false) });
  await host.keys("iX<esc>:wq<ret>");
  assert.equal(host.text, "Xone");
  assert.equal(host.status, "':wq' is not available in this editor");
  assert.deepEqual(calls, ["write"], "a refused write does not quit");
});

test("with onCommand, a session goes back to its buffer", async () => {
  await load();
  const other = open("other text", { name: "other's \"file\" %.md", onCommand: () => false });
  const host = open("one", { onCommand: () => false });
  const plain = open("plain", { name: "plain" });
  await host.session.exec("kakoune-host-show-buffer %{other's \"file\" %.md}");
  await host.keys("iX<esc>");
  await host.keys("ga");
  await host.keys("iY<esc>");
  await other.session.exec("kakoune-host-show-buffer notes.md");
  await other.keys("iZ<esc>");
  assert.equal(host.text, "XYone");
  assert.equal(other.text, "Zother text");
  // Only this session: others may show what they like.
  await plain.session.exec("edit -scratch *other*");
  await plain.keys("iZ<esc>");
  assert.equal(plain.text, "plain");
});

test("without the options, commands and undo are Kakoune's own", async () => {
  await load();
  const host = open("one two");
  await host.keys("wd");
  await host.keys("u");
  assert.equal(host.text, "one two");
  await host.keys(":w<ret>");
  assert.match(host.status, /cannot write a non file buffer/);
  await host.keys(":q<ret>");
  assert.equal(host.exit, 0);
});
