export const WELCOME = `# Kakoune, in your browser

This is the real Kakoune: the upstream C++ source, compiled to WebAssembly with
Emscripten, rendering through its own \`-ui json\` protocol. It is not an
emulation, so every command, key and option behaves exactly like \`kak\`.

## Try it

- \`%\` select the whole buffer, \`s\` then a regex to split selections
- \`x\` select line, \`<a-s>\` split on lines, \`<a-j>\` join
- \`:colorscheme \` lists the colorschemes (try gruvbox-dark), \`:e foo.js\` opens a file
- \`:w\` writes to this browser's storage (IndexedDB), so files survive a reload
- \`:e ~/.config/kak/kakrc\` is your kakrc, sourced on start up; "import kakrc" (top
  right) checks a desktop kakrc and keeps what works here

## What does not work

There is no \`fork()\`/\`exec()\` in WebAssembly, so nothing can spawn a shell:
\`%sh{}\` expansions, \`|\` \`!\` \`$\` pipes, \`:grep\`, \`:make\`, \`:git\` and
\`:doc\` fail with an error. Open the page with \`?shell=1\` (in a browser with JSPI)
to run them in a Linux VM in the page instead (unkernel, busybox). Kakscript itself (\`define-command\`, hooks,
highlighters, \`evaluate-commands\`, registers, mappings) works fully.

Some chords, such as \`<c-w>\` and \`<c-t>\`, are reserved by the browser.
`;
