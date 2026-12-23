// The JSPI shell build, with a fake shell that answers after a delay so that
// every shell command really suspends Kakoune (run `pnpm build` first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { KakouneEngine, checkKakrc, loadKakouneModule, shellSupported } from "../dist/index.js";

const quiet = { print: () => {}, printErr: () => {} };
// By package name, so the "exports" entry is what's tested.
const shellBuild = () => import("kakoune-wasm/shell");
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const calls = [];

/** Understands just enough `sh` for the tests. */
async function fakeShell({ cmd, params, env, input }) {
  calls.push({ cmd, params, env, input });
  await delay(5);
  const vars = Object.fromEntries(env.map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)]));
  if (cmd === "sort") return { stdout: input.split("\n").filter(Boolean).sort().join("\n") + "\n", stderr: "", status: 0 };
  if (cmd.startsWith("sleep")) { await delay(100); return { stdout: "slept", stderr: "", status: 0 }; }
  if (cmd === "explode") throw new Error("the VM is gone");
  if (cmd === "warn") return { stdout: "", stderr: "careful", status: 1 };
  const echo = /^echo (.*)$/.exec(cmd);
  if (echo) return { stdout: echo[1].replace(/\$(\w+)/g, (_, n) => vars[n] ?? "") + "\n", stderr: "", status: 0 };
  return { stdout: "", stderr: `sh: ${cmd}: not found`, status: 127 };
}

const skip = !shellSupported() && "no JSPI in this runtime";

function mirror(engine, text) {
  const host = { text, events: [] };
  host.session = engine.open({
    text,
    onEvent(e) {
      host.events.push(e);
      if (e.changes) {
        const lines = (host.text + "\n").split(/(?<=\n)/);
        for (const [line, removed, inserted] of [...e.changes].reverse())
          lines.splice(line, removed, ...inserted.split(/(?<=\n)/).filter(Boolean));
        host.text = lines.join("").slice(0, -1);
      }
    },
  });
  return host;
}

async function settle(engine) {
  // Until no shell command runs and the queue is drained.
  for (let i = 0; i < 200; i++) {
    await delay(10);
    if (!engine.shellBusy) {
      await delay(10);
      if (!engine.shellBusy) return;
    }
  }
  throw new Error("shell never settled");
}

const read = (engine, path) => engine.module.FS.readFile(path, { encoding: "utf8" });

// Disposed after each test, even a failing one (its timers would keep node alive).
async function load(t, options) {
  const engine = await KakouneEngine.load({ ...quiet, shell: fakeShell, shellBuild, ...options });
  t.after(() => engine.dispose());
  return engine;
}

test("%sh{} runs on the host shell with the $kak_* variables", { skip }, async (t) => {
  const engine = await load(t);
  const host = mirror(engine, "");
  await host.session.exec("declare-option str who world; echo -to-file /tmp/sh1 %sh{echo hello $kak_opt_who}");
  assert.equal(read(engine, "/tmp/sh1"), "hello world");
  assert.deepEqual(calls.at(-1).env, ["kak_opt_who=world"]);
});

test("| pipes the selections through the shell and the host mirrors the result", { skip }, async (t) => {
  const engine = await load(t);
  const host = mirror(engine, "pear\napple\nfig");
  await host.session.keys("%|sort<ret>");
  await settle(engine);
  assert.equal(host.text, "apple\nfig\npear");
});

test("keys sent while a shell command runs are applied after it, in order", { skip }, async (t) => {
  const engine = await load(t);
  const host = mirror(engine, "x");
  const busy = [];
  engine.onShellBusy((b) => busy.push(b));
  void host.session.exec("echo -to-file /tmp/sh3 %sh{sleep 1}");
  await delay(20); // after the session's own open call
  assert.equal(engine.shellBusy, true);
  host.session.keys("g", "g", "O", "a", "b", "c", "<esc>");
  host.session.keys("g", "j", "o", "d", "<esc>");
  await settle(engine);
  assert.equal(read(engine, "/tmp/sh3"), "slept");
  assert.equal(host.text, "abc\nx\nd");
  assert.deepEqual(busy, [true, false]);
});

test("a failing shell is a Kakoune error that try/catch handles; stderr goes to *debug*", { skip }, async (t) => {
  const engine = await load(t);
  const host = mirror(engine, "");
  await host.session.exec("try %{ echo %sh{explode} } catch %{ echo -to-file /tmp/sh4 caught: %val{error} }");
  assert.equal(read(engine, "/tmp/sh4"), "caught: shell: the VM is gone");
  await host.session.exec("echo %sh{warn}; evaluate-commands -buffer *debug* %{ write -force /tmp/debug }");
  assert.match(read(engine, "/tmp/debug"), /shell stderr: <<<\ncareful>>>/);
});

test("a %sh{} in the kakrc runs at start up", { skip }, async (t) => {
  const engine = await load(t, { kakrc: true, userKakrc: "declare-option str boot %sh{echo booted}\n" });
  const host = mirror(engine, "");
  await host.session.exec("echo -to-file /tmp/sh5 %opt{boot}");
  assert.equal(read(engine, "/tmp/sh5"), "booted");
});

test("checkKakrc with a shell runs %sh{} instead of commenting it out", { skip }, async () => {
  const report = await checkKakrc("set-option global tabstop %sh{echo 3}\nevaluate-commands %sh{explode}\n", { shell: fakeShell, shellBuild });
  assert.deepEqual(report.units.map((u) => u.status), ["ok", "failed"]);
  assert.match(report.units[1].error, /the VM is gone/);
});

test("deleting a session's buffer ends the session, and the engine goes on", { skip }, async (t) => {
  const engine = await KakouneEngine.load({ ...quiet, shell: fakeShell, shellBuild, config: "alias global bd delete-buffer!; alias global W write" });
  t.after(() => engine.dispose());
  const asked = [];
  const open = (text, name) => {
    const host = { text, exits: 0 };
    host.session = engine.open({ text, name, onCommand: (c) => void asked.push(c.name), onEvent(e) {
      if (e.exit !== undefined) host.exits++;
      if (e.changes) host.text = e.changes[0][2].slice(0, -1);
    } });
    return host;
  };
  const other = open("theirs", "other.md");
  const host = open("one", "one.md");
  await host.session.exec("nop %sh{echo a}");
  void host.session.keys(":W<ret>");
  await delay(10);
  void host.session.keys(":evaluate-commands %sh{echo bd}<ret>");
  await delay(60);
  assert.equal(host.exits, 1);
  assert.deepEqual(asked, ["write", "delete-buffer"]);
  void other.session.paste("X");
  void other.session.keys("iY<esc>");
  await delay(30);
  assert.equal(other.exits, 0);
  assert.match(other.text, /X.*Y|Y.*X/);
});

test("a session that can't be opened closes, and tells the host", { skip }, async (t) => {
  const engine = await load(t);
  engine.module._kak_bridge_open = async () => -1;
  const errors = [];
  const session = engine.open({ text: "one", onEvent: () => {}, onError: (e) => errors.push(e.message) });
  await settle(engine);
  assert.deepEqual(errors, ["Kakoune could not open a session"]);
  assert.equal(session.isClosed, true);
});

test("without onError, a session that can't be opened is logged", { skip }, async (t) => {
  const engine = await load(t);
  engine.module._kak_bridge_open = async () => -1;
  const { error } = console;
  const logged = [];
  console.error = (_, e) => logged.push(e.message);
  t.after(() => (console.error = error));
  const session = engine.open({ text: "one", onEvent: () => {} });
  await settle(engine);
  assert.deepEqual([logged, session.isClosed], [["Kakoune could not open a session"], true]);
});

test("a trap in a suspended call ends the engine, and its sessions are told", { skip }, async (t) => {
  const engine = await load(t);
  const errors = [];
  const onError = (e) => errors.push(e.message);
  const session = engine.open({ text: "one", onEvent: () => {}, onError });
  await settle(engine);
  engine.module._kak_bridge_exec = async () => {
    await delay(5);
    throw new WebAssembly.RuntimeError("unreachable");
  };
  // Those that wait are done too.
  await Promise.all([session.exec("nop"), session.keys("x"), session.replace(0, 0, 0, 0, "x"), session.paste("x")]);
  await delay(5);
  assert.deepEqual([errors, session.isClosed], [["unreachable"], true]);
  engine.open({ text: "one", onEvent: () => {}, onError });
  await delay(5);
  assert.deepEqual(errors, ["unreachable", "Kakoune has failed"]);
});

test("an edit made while the host gets an event reaches Kakoune at once", { skip }, async (t) => {
  const engine = await load(t);
  const replace = engine.module._kak_bridge_replace;
  let replaced = 0;
  engine.module._kak_bridge_replace = (...args) => (replaced++, replace(...args));
  const seen = [];
  const session = engine.open({ text: "one", onEvent(e) {
    if (!e.changes || seen.length) return;
    void session.replace(0, 0, 0, 0, ">");
    seen.push(replaced);
  } });
  await settle(engine);
  await session.keys("d");
  await settle(engine);
  assert.deepEqual(seen, [1]);
  assert.equal(await session.text(), ">ne");
});

test("a shell without shellBuild is a clear error, before anything is loaded", async () => {
  const message = /Pass `shellBuild: \(\) => import\("kakoune-wasm\/shell"\)`/;
  await assert.rejects(KakouneEngine.load({ ...quiet, shell: fakeShell }), message);
  await assert.rejects(loadKakouneModule({ ...quiet, shell: true }), message);
  await assert.rejects(checkKakrc("echo hi", { shell: fakeShell }), message);
});

test("the main entry never imports the shell build, so bundlers leave it out", () => {
  // Every module reachable from dist/index.js through relative imports.
  const seen = new Set();
  const visit = (url) => {
    if (seen.has(url.href)) return;
    seen.add(url.href);
    if (!url.pathname.endsWith(".js")) return;
    const source = readFileSync(url, "utf8");
    for (const [, spec] of source.matchAll(/\b(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g)) visit(new URL(spec, url));
  };
  visit(new URL("../dist/index.js", import.meta.url));
  const reached = [...seen].map((href) => href.slice(href.indexOf("/dist/") + 1));
  assert.ok(reached.includes("dist/wasm/kak.mjs"), reached.join(", "));
  assert.ok(!reached.some((path) => path.includes("wasm-shell")), reached.join(", "));
  assert.ok(!reached.includes("dist/shell.js"));
});
