import { Kakoune } from "./kakoune";
import { charKey, keyFromEvent, openKakrcDialog, shellSupported, type KakouneShell } from "kakoune-wasm";
import { Renderer } from "./renderer";
import { WELCOME } from "./welcome";
import "./style.css";

const host = document.querySelector<HTMLElement>("#kak")!;
const loading = document.querySelector<HTMLElement>("#loading")!;
const renderer = new Renderer(host);

// A hidden textarea receives focus so that IME composition, dead keys and
// mobile keyboards work; named keys and modifier chords are taken on keydown.
const input = document.createElement("textarea");
input.className = "kak-input";
input.autocapitalize = "off";
input.autocomplete = "off";
input.spellcheck = false;
input.setAttribute("autocorrect", "off");
input.setAttribute("aria-label", "Kakoune input");
host.append(input);

// ?shell=1: experimental shell commands through a Linux VM (needs JSPI).
const hint = document.querySelector<HTMLElement>(".hint")!;
let shell: KakouneShell | undefined;
if (new URLSearchParams(location.search).has("shell")) {
  const { loadShell } = await import("./shell");
  if (shellSupported()) {
    loading.textContent = "Booting Linux for the shell…";
    shell = await loadShell((msg) => { hint.textContent = msg; });
  } else {
    hint.textContent = "shell: this browser has no JSPI (WebAssembly.Suspending)";
  }
}

const kak = await Kakoune.start({
  shell,
  args: ["welcome.md"],
  seedFiles: {
    "welcome.md": WELCOME,
    ".config/kak/kakrc": "# Your kakrc. It persists in this browser (IndexedDB).\n# Reload the page to apply changes.\n\n",
  },
  onMessage: (msg) => renderer.handle(msg),
  onExit: (status) => {
    loading.hidden = false;
    loading.innerHTML = `Kakoune exited (status ${status}). <button type="button">Restart</button>`;
    loading.querySelector("button")!.onclick = () => location.reload();
  },
});
loading.hidden = true;

// Only fetched when the shell is on: kakoune-wasm leaves the shell build out otherwise.
const shellBuild = () => import("kakoune-wasm/shell");

// --- kakrc import ----------------------------------------------------------
document.querySelector("#kakrc-button")!.addEventListener("click", () => {
  void openKakrcDialog({
    initial: kak.readHomeFile(".config/kak/kakrc"),
    check: { shell, shellBuild },
    onSave: async (kakrc) => {
      await kak.writeHomeFile(".config/kak/kakrc", kakrc);
      location.reload();
    },
  }).then(() => focus());
});

// --- size ------------------------------------------------------------------
function resize() {
  const cell = renderer.measure();
  const rect = host.getBoundingClientRect();
  const rows = Math.max(3, Math.floor(rect.height / cell.h));
  const cols = Math.max(10, Math.floor(rect.width / cell.w));
  renderer.setSize(rows, cols);
  kak.send("resize", rows, cols);
}
new ResizeObserver(resize).observe(host);
resize();

// --- keyboard --------------------------------------------------------------
const focus = () => input.focus({ preventScroll: true });
focus();
host.addEventListener("mousedown", (e) => { e.preventDefault(); focus(); });

input.addEventListener("keydown", (e) => {
  const key = keyFromEvent(e);
  if (key === undefined) return;
  e.preventDefault();
  kak.send("keys", key);
});

input.addEventListener("input", (e) => {
  const ev = e as InputEvent;
  if (ev.isComposing) return;
  if (input.value) kak.send("keys", ...[...input.value].map(charKey));
  input.value = "";
});
input.addEventListener("compositionend", () => {
  if (input.value) kak.send("keys", ...[...input.value].map(charKey));
  input.value = "";
});

input.addEventListener("paste", (e) => {
  const text = e.clipboardData?.getData("text/plain");
  if (!text) return;
  e.preventDefault();
  kak.send("paste", text);
});

// --- mouse -----------------------------------------------------------------
const BUTTONS = ["left", "middle", "right"];
let pressed: string | null = null;
host.addEventListener("mousedown", (e) => {
  const { line, column } = renderer.coordAt(e.clientX, e.clientY);
  pressed = BUTTONS[e.button] ?? "left";
  kak.send("mouse_press", pressed, line, column);
});
window.addEventListener("mousemove", (e) => {
  if (!pressed) return;
  const { line, column } = renderer.coordAt(e.clientX, e.clientY);
  kak.send("mouse_move", line, column);
});
window.addEventListener("mouseup", (e) => {
  if (!pressed) return;
  const { line, column } = renderer.coordAt(e.clientX, e.clientY);
  kak.send("mouse_release", pressed, line, column);
  pressed = null;
});
host.addEventListener("contextmenu", (e) => e.preventDefault());
let wheel = 0;
host.addEventListener("wheel", (e) => {
  e.preventDefault();
  wheel += e.deltaMode === 1 ? e.deltaY : e.deltaY / 40;
  const amount = Math.trunc(wheel);
  if (!amount) return;
  wheel -= amount;
  const { line, column } = renderer.coordAt(e.clientX, e.clientY);
  kak.send("scroll", amount, line, column);
}, { passive: false });
