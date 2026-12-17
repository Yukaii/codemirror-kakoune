#!/usr/bin/env bash
# Save the edits made in .kakoune/ (including new files) to patches/kakoune-wasm.patch.
set -euo pipefail
PKG_DIR="$(cd "$(dirname "$0")/.." && pwd)"
git -C "$PKG_DIR/.kakoune" add -A
git -C "$PKG_DIR/.kakoune" diff --cached HEAD > "$PKG_DIR/patches/kakoune-wasm.patch"
git -C "$PKG_DIR/.kakoune" diff --cached HEAD --stat | tail -1
