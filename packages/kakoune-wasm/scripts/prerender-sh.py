#!/usr/bin/env python3
"""Pre-render `evaluate-commands %sh{...}` blocks in kakscript files, in place.

Most bundled colorschemes only use %sh{} as a template: shell variables hold
the palette and `echo` prints `face` commands. That output does not depend on
the editor state, so we run it once at build time with a real shell and inline
the result, since the WebAssembly build cannot spawn one at runtime.

Blocks that reference editor state ($kak_*) or fail are left untouched.

usage: prerender-sh.py FILE...
"""
import subprocess
import sys

MARKER = "evaluate-commands %sh{"


def find_block_end(text: str, start: int) -> int:
    """Index just past the `}` closing the block opened right before `start`.

    Kakoune matches %sh{...} delimiters by counting nested braces only, so we do too.
    """
    depth = 1
    i = start
    while i < len(text):
        c = text[i]
        if c == "{":
            depth += 1
        elif c == "}":
            depth -= 1
            if depth == 0:
                return i + 1
        i += 1
    raise ValueError("unbalanced %sh{ block")


def prerender(text: str, path: str) -> str:
    out, pos = [], 0
    while (start := text.find(MARKER, pos)) != -1:
        body_start = start + len(MARKER)
        end = find_block_end(text, body_start)
        body = text[body_start:end - 1]
        out.append(text[pos:start])
        if "kak_" in body:
            out.append(text[start:end])
        else:
            res = subprocess.run(["/bin/sh", "-c", body], capture_output=True, text=True, env={"PATH": "/usr/bin:/bin"})
            if res.returncode != 0:
                print(f"prerender-sh: {path}: block failed, keeping it: {res.stderr.strip()}", file=sys.stderr)
                out.append(text[start:end])
            else:
                out.append(f"# pre-rendered from %sh{{}} at build time\n{res.stdout}")
        pos = end
    out.append(text[pos:])
    return "".join(out)


for path in sys.argv[1:]:
    with open(path) as f:
        text = f.read()
    if MARKER in text:
        with open(path, "w") as f:
            f.write(prerender(text, path))
