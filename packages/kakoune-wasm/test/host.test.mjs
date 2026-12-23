// The host side of a session: undo, `:w` and friends (no C++ involved).
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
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
  const host = open("one", { onCommand: (c) => !!calls.push([c.name, c.force, ...c.args]) });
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
  await plain.session.exec("edit! -scratch *other*");
  await plain.keys("iZ<esc>");
  assert.equal(plain.text, "plain");
});

test("aliases to the commands reach onCommand too, wherever they are defined", async () => {
  await load({ config: "alias global W write; alias global bd delete-buffer; alias global Q quit; alias global o edit; alias global bb buffer" });
  const calls = [];
  const host = open("one", { onCommand: (c) => !!calls.push([c.name, c.force, ...c.args]) });
  const other = open("theirs", { onCommand: () => false });
  for (const command of ["W a.md", "bd", "Q", "o other.md", "bb other.md", "alias global x delete-buffer", "x", "alias window y rename-buffer", "y z",
    "evaluate-commands %{ evaluate-commands -draft quit }"])
    await host.keys(`:${command}<ret>`);
  assert.deepEqual(calls, [
    ["write", false, "a.md"], ["delete-buffer", false], ["quit", false], ["edit", false, "other.md"], ["buffer", false, "other.md"],
    ["delete-buffer", false], ["rename-buffer", false, "z"], ["quit", false],
  ]);
  await host.keys("iX<esc>");
  assert.equal(host.text, "Xone");
  assert.equal(other.text, "theirs");
  assert.equal(host.exit, undefined);
});

test("a session ends when its buffer is deleted or its client quits, and the engine goes on", async () => {
  await load({ config: "alias global bd delete-buffer!; alias global Q quit!" });
  const calls = [];
  const onCommand = (c) => !!calls.push([c.name, c.force]);
  const other = open("theirs", { name: "other.md", onCommand });
  for (const command of ["bd", "Q"]) {
    const host = open("one", { onCommand });
    await host.keys("iX<esc>");
    await host.keys(`:${command}<ret>`);
    assert.equal(host.exit, 0, command);
    assert.ok(host.session.isClosed);
    await host.keys("iHELLO<esc>");
  }
  const victim = open("one", { name: "victim.md", onCommand });
  await other.keys(":bd victim.md<ret>");
  assert.equal(victim.exit, 0);
  assert.deepEqual(calls, [["delete-buffer", true], ["quit", true], ["delete-buffer", true]]);
  await other.keys("iY<esc>");
  assert.equal(other.text, "Ytheirs");
  // Without `onCommand` too.
  const plain = open("one", { name: "plain.md" });
  await plain.keys(":bd<ret>");
  assert.equal(plain.exit, 0);
  const again = open("again", { name: "plain.md", onCommand });
  await again.keys("iZ<esc>");
  assert.equal(again.text, "Zagain");
});

test("kill does not stop the engine, from any buffer", async () => {
  await load();
  const calls = [];
  const host = open("one", { onCommand: (c) => !!calls.push(c.name) });
  await host.keys(":evaluate-commands -buffer *debug* %{ kill }<ret>");
  await host.keys(":evaluate-commands -buffer *debug* %{ kill! }<ret>");
  await host.keys(":evaluate-commands -draft %{ kill }<ret>");
  assert.deepEqual(calls, ["quit"]);
  await host.keys("iX<esc>");
  assert.equal(host.text, "Xone");
});

test("a session keeps its commands, undo and buffer when its client is renamed", async () => {
  await load();
  const calls = [];
  const host = open("one", { onCommand: (c) => !!calls.push(c.name), onUndo: (kind) => void calls.push(kind) });
  const other = open("theirs", { name: "other.md", onCommand: () => false });
  await host.keys(":rename-client foo<ret>");
  await host.keys("u");
  await host.keys(":w<ret>");
  await host.session.exec("kakoune-host-show-buffer other.md");
  await host.keys("iX<esc>");
  assert.deepEqual(calls, ["undo", "write"]);
  assert.equal(host.text, "Xone");
  assert.equal(other.text, "theirs");
});

test("any buffer name works", async () => {
  await load();
  open("other", { name: "other.md" });
  for (const name of ["a§b", "-name", "it's", "%val{client} \"x\""]) {
    const host = open("one", { name, onCommand: () => false });
    await host.session.exec("kakoune-host-show-buffer other.md");
    await host.keys("iX<esc>");
    assert.equal(host.text, "Xone", name);
  }
});

test("commands run for all buffers reach their sessions", async () => {
  await load();
  const calls = [];
  const a = open("a", { name: "a.md", onCommand: (c) => !!calls.push(["a", c.name]) });
  open("b", { name: "b.md", onCommand: (c) => !!calls.push(["b", c.name]) });
  await a.keys(":evaluate-commands -buffer * w<ret>");
  assert.deepEqual(calls, [["a", "write"], ["b", "write"]]);
});

test("a refused command ends the command line", async () => {
  await load();
  const calls = [];
  const host = open("one", { onCommand: (c) => (calls.push(c.name), c.name !== "write") });
  await host.keys(":w; q<ret>");
  assert.deepEqual(calls, ["write"]);
  assert.equal(host.status, "':w' is not available in this editor");
  await host.keys(":q<ret>");
  assert.deepEqual(calls, ["write", "quit"]);
});

test("onCommand may be asynchronous", async () => {
  await load();
  const calls = [];
  const saves = [];
  const host = open("one", {
    onCommand(c) {
      calls.push(c.name);
      return c.name !== "write" || new Promise((resolve, reject) => saves.push({ resolve, reject }));
    },
  });
  await host.keys(":wq<ret>");
  await host.keys(":db<ret>");
  assert.deepEqual(calls, ["write"], "waits for the save");
  saves[0].resolve(true);
  await wait();
  assert.deepEqual(calls, ["write", "quit", "delete-buffer"]);

  calls.length = 0;
  const { error } = console;
  console.error = () => {};
  await host.keys(":w; q<ret>");
  saves[1].reject(new Error("offline"));
  await wait();
  console.error = error;
  assert.deepEqual(calls, ["write"]);
  assert.equal(host.status, "':w' is not available in this editor");
  await host.keys(":wq<ret>");
  saves[2].resolve(false);
  await wait();
  assert.deepEqual(calls, ["write", "write"]);
});

test("pasting in insert mode in a buffer that became read-only is an error, not an exception", async () => {
  await load();
  const host = open("one");
  await host.keys("i");
  await host.session.exec("set-option buffer readonly true");
  await host.session.paste("text");
  await wait();
  assert.equal(host.text, "one");
  assert.match(host.status, /buffer is read-only/);
});

test("pasted text, keys and the host's edits are handled in order", async () => {
  await load();
  const host = open("one\ntwo");
  await wait();
  void host.session.keys("i");
  void host.session.paste("X\n");
  void host.session.keys("Y<esc>");
  // Made to the text that the host has so far.
  host.lines[1] = "2wo\n";
  void host.session.replace(1, 0, 1, 1, "2");
  await wait();
  assert.equal(host.text, "X\nYone\n2wo");
  await host.session.exec("execute-keys -draft '%\"ay'; echo -to-file /tmp/text -- %reg{a}");
  assert.equal(engine.module.FS.readFile("/tmp/text", { encoding: "utf8" }), `${host.text}\n`);
});

test("a host may open and close sessions while it handles an event", async () => {
  await load();
  for (let round = 0; round < 10; round++) {
    const hosts = [];
    const first = engine.open({
      text: "first",
      onEvent(e) {
        if (e.mode !== "insert") return;
        hosts[0].session.close();
        for (let i = 0; i < 9; i++) hosts.push(open(`new ${i}`, { name: `new ${i}` }));
      },
    });
    hosts.push(open("closed", { name: "closed" }), open("two", { name: "two" }));
    await wait();
    void first.keys("i");
    await hosts[1].keys("iX<esc>");
    assert.equal(hosts[1].text, "Xtwo");
    for (const host of hosts) host.session.close();
    first.close();
  }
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

test("characters that Kakoune can't hold keep the text around them", async () => {
  await load();
  const text = "a\0b\nc\ud83dd\n\udc00\ufdd0\ufdefe";
  const host = open(text);
  await host.keys("ix<esc>");
  assert.equal(host.text, `x${text}`);
  // Yanked, pasted, typed and searched for.
  await host.keys("%y<a-p>");
  assert.equal(host.text, `x${text}\nx${text}`);
  await host.session.paste("p\0q");
  await host.keys("ggi\0<esc>%s\\0<ret>c0<esc>".replace("\\0", "\0"));
  assert.ok(!host.text.includes("\0") && host.text.includes("a0b"), JSON.stringify(host.text));
  // A host edit that makes and takes apart a pair.
  const pair = open("\ud83d!\ude00", { name: "pair" });
  await wait();
  void pair.session.replace(0, 1, 0, 2, "");
  assert.equal(await pair.session.text(), "😀");
  await pair.keys("glir<esc>");
  assert.equal(await pair.session.text(), pair.lines.join("").slice(0, -1).replace("!", ""));
});

test("no more than 31 kinds of such characters cost the others nothing", async () => {
  await load();
  const all = Array.from({ length: 40 }, (_, i) => String.fromCharCode(0xd800 + i) + "x").join("");
  const host = open(`${all}\nend`);
  await host.keys("geix<esc>");
  assert.equal(host.text, `${all}\nendx`);
});

test("events tell whether the user's input led to them", async () => {
  await load();
  const inputs = [];
  const session = engine.open({ text: "one\ntwo", onEvent: (e) => e.ui || inputs.push(e.input) });
  const after = async (promise) => {
    await promise;
    await wait();
    return inputs.splice(0);
  };
  await after();
  assert.deepEqual(await after(session.keys("l")), [true]);
  assert.deepEqual(await after(session.replace(0, 0, 0, 0, "new ")), [undefined]);
  assert.deepEqual(await after(session.select([[1, 0, 1, 1]])), [undefined]);
  assert.deepEqual(await after(session.paste("x")), [true]);
  assert.deepEqual(await after(session.exec("execute-keys gg")), [true]);
  assert.deepEqual(await after(session.select([[1, 0, 1, 0]])), [undefined]);
});

test("text() is the text of the buffer", async () => {
  await load();
  const host = open("\ufeffone\r\n\0two\n");
  assert.equal(await host.session.text(), "\ufeffone\r\n\0two\n");
  void host.session.keys("x"); // selects, and does not change it
  void host.session.keys("d");
  assert.equal(await host.session.text(), "\0two\n");
  assert.equal(host.text, "\0two\n");
  assert.equal(await open("", { name: "empty" }).session.text(), "");
  host.session.close();
  await assert.rejects(host.session.text(), /closed/);
});

test("only true counts as an answer to a command", async () => {
  await load();
  const calls = [];
  const host = open("one", { onCommand: (c) => void calls.push(c.name) });
  await host.keys(":q<ret>");
  assert.match(host.status, /':q' is not available in this editor/);
  await host.keys(":wq<ret>");
  const saved = open("two", { name: "two.md", onCommand: async (c) => void calls.push(c.name) });
  await saved.keys(":wq<ret>");
  assert.match(saved.status, /':wq' is not available/);
  assert.deepEqual(calls, ["quit", "write", "write"]);
});

test("onUndo can be set and removed later", async () => {
  await load();
  const calls = [];
  const host = open("one two");
  await host.keys("d");
  host.session.setOnUndo((kind) => void calls.push(kind));
  await host.keys("u");
  host.session.setOnUndo((kind) => void calls.push(`new ${kind}`));
  await host.keys("U");
  assert.equal(host.text, "ne two");
  host.session.setOnUndo();
  await host.keys("u");
  assert.equal(host.text, "one two");
  assert.deepEqual(calls, ["undo", "new redo"]);
});

test("text() may be called again before it is done, and rejects once the session is closed", async () => {
  await load();
  const host = open("one");
  const { session } = host;
  void session.keys("x");
  assert.deepEqual(await Promise.all([session.text(), session.text()]), ["one", "one"]);
  void session.keys("iZ<esc>");
  assert.equal(await session.text(), "Zone");
  assert.equal(host.text, "Zone"); // the host has got the events by then
  const late = assert.rejects(session.text(), /closed/);
  session.close();
  await late;
  const other = open("other", { name: "other" });
  const disposed = assert.rejects(other.session.text(), /closed/);
  engine.dispose();
  await disposed;
});

test("a command runs after the keys before it, and before the host's next edit", async () => {
  await load();
  const host = open("one\ntwo");
  await wait();
  void host.session.keys("iX<esc>");
  void host.session.exec("execute-keys ggd");
  void host.session.keys("iY<esc>");
  host.lines[1] = "2wo\n"; // made to the text that the host has
  void host.session.replace(1, 0, 1, 1, "2");
  await wait();
  assert.equal(await host.session.text(), host.text);
  assert.equal(host.text, "Yone\n2wo");
});

test("a host can get its events before it edits in response to those of another session", async () => {
  await load();
  const b = open("one\ntwo", { name: "b" });
  const pending = [];
  const a = engine.open({
    text: "aaa",
    onEvent(e) {
      if (!e.changes) return;
      pending.push(b.session.pendingEvents.map(({ changes }) => changes).filter(Boolean));
      b.session.flush();
      pending.push(b.session.pendingEvents);
      b.lines[0] = `+${b.lines[0]}`;
      void b.session.replace(0, 0, 0, 0, "+");
    },
  });
  // The last session gets its events last.
  const order = [];
  await a.exec("evaluate-commands -buffer * %{ try %{ execute-keys ggxd } }");
  await wait();
  order.push(...pending);
  assert.deepEqual(order.at(-1), []);
  assert.equal(b.text, "+two");
  assert.equal(await b.session.text(), b.text);
});

test("a session that can't be opened is an error", async () => {
  await load();
  engine.module._kak_bridge_open = () => -1;
  assert.throws(() => open("one"), /could not open/);
  engine.dispose();
  assert.throws(() => open("one"), /disposed/);
});

test("the published types have nothing internal", async () => {
  const types = await readFile(new URL("../dist/engine.d.ts", import.meta.url), "utf8");
  assert.doesNotMatch(types, /@internal|closeNow|handleHostMessage|scheduleTick/);
});
