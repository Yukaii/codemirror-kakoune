#!/usr/bin/env bash
# Build upstream Kakoune (mawww/kakoune) to WebAssembly with Emscripten.
#
#   ./scripts/build-wasm.sh           # release build
#   DEBUG=1 ./scripts/build-wasm.sh   # -O0 -g, assertions on
#
# Output, two ES module factories (`createKakoune`) from one compile:
#   src/wasm/kak.{mjs,wasm}        no shell: %sh{}, |, ! and $ fail with an error
#   src/wasm-shell/kak.{mjs,wasm}  shell commands go to the host (Module.kakShell),
#                                  waited for with JSPI; exports return Promises
set -euo pipefail

KAK_REPO="${KAK_REPO:-https://github.com/mawww/kakoune.git}"
KAK_REV="${KAK_REV:-45992271e91a4ba7b1b1826953259327c782ff6c}"

APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
SRC_DIR="$APP_DIR/.kakoune"
BUILD_DIR="$APP_DIR/.build"
OUT_DIR="$APP_DIR/src/wasm"
JOBS="${JOBS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 4)}"

command -v em++ >/dev/null || { echo "em++ not found: install emscripten (brew install emscripten)" >&2; exit 1; }

# 1. Fetch the pinned upstream revision and apply our browser patch.
#    Edit sources in .kakoune/ directly, then save them with scripts/update-patch.sh.
if [ ! -d "$SRC_DIR/.git" ]; then
  git clone --filter=blob:none "$KAK_REPO" "$SRC_DIR"
elif [ "$(git -C "$SRC_DIR" rev-parse HEAD)" = "$KAK_REV" ]; then
  git -C "$SRC_DIR" add -A
  if ! git -C "$SRC_DIR" diff --cached HEAD | cmp -s - "$APP_DIR/patches/kakoune-wasm.patch"; then
    echo "error: .kakoune/ has edits that are not in patches/kakoune-wasm.patch." >&2
    echo "       Run scripts/update-patch.sh to keep them, or FORCE=1 to discard them." >&2
    [ -n "${FORCE:-}" ] || exit 1
  fi
fi
git -C "$SRC_DIR" fetch --quiet origin "$KAK_REV" 2>/dev/null || true
git -C "$SRC_DIR" reset --quiet --hard "$KAK_REV"
git -C "$SRC_DIR" clean -fdq
git -C "$SRC_DIR" apply --index "$APP_DIR/patches/kakoune-wasm.patch"

# 2. Compile.
if [ -n "${DEBUG:-}" ]; then
  OPT="-O0 -g -DKAK_DEBUG"; LINK_OPT="-O0 -g -sASSERTIONS=2"
else
  OPT="-O2"; LINK_OPT="-O2"
fi
CXXFLAGS="-std=c++2b $OPT -fsized-deallocation -fwasm-exceptions -Wno-unused-parameter -Wno-sign-compare"
KAK_VERSION="$(git -C "$SRC_DIR" describe --tags --always | sed s/^v//)-wasm"

SHELL_OUT_DIR="$APP_DIR/src/wasm-shell"
mkdir -p "$BUILD_DIR/obj" "$BUILD_DIR/obj-shell" "$OUT_DIR" "$SHELL_OUT_DIR"
# Rebuild everything when flags change.
if [ "$(cat "$BUILD_DIR/flags" 2>/dev/null)" != "$CXXFLAGS" ]; then
  rm -f "$BUILD_DIR"/obj/*.o "$BUILD_DIR"/obj-shell/*.o
  printf '%s' "$CXXFLAGS" > "$BUILD_DIR/flags"
fi

cat > "$BUILD_DIR/Makefile" <<EOF
SRCS := \$(wildcard $SRC_DIR/src/*.cc)
OBJS := \$(patsubst $SRC_DIR/src/%.cc,$BUILD_DIR/obj/%.o,\$(SRCS))
# Only shell_manager.cc differs in the shell build.
SHELL_OBJ := $BUILD_DIR/obj-shell/shell_manager.o
all: \$(OBJS) \$(SHELL_OBJ)
$BUILD_DIR/obj/%.o: $SRC_DIR/src/%.cc
	@echo "  CXX \$(notdir \$<)"
	@em++ $CXXFLAGS -MMD -c \$< -o \$@
\$(SHELL_OBJ): $SRC_DIR/src/shell_manager.cc
	@echo "  CXX shell_manager.cc (shell)"
	@em++ $CXXFLAGS -DKAK_WASM_SHELL -MMD -c \$< -o \$@
-include \$(OBJS:.o=.d) \$(SHELL_OBJ:.o=.d)
EOF
make -s -C "$BUILD_DIR" -j"$JOBS"
# Upstream's Makefile generates this translation unit the same way.
echo "namespace Kakoune { const char *version = \"$KAK_VERSION\"; }" > "$BUILD_DIR/version.cc"
em++ $CXXFLAGS -c "$BUILD_DIR/version.cc" -o "$BUILD_DIR/obj/version.o"

# 3. Assemble the runtime tree that gets embedded at /kak/share/kak.
RUNTIME="$BUILD_DIR/runtime"
rm -rf "$RUNTIME" && mkdir -p "$RUNTIME/rc"
# (share/kak/* are symlinks into the top level of the repo)
cp -R "$SRC_DIR/colors" "$RUNTIME/colors"
# Filetypes (highlighters, indentation, extension detection) are pure kakscript.
# Most tools wrap external programs (git, grep, make, ...) or run %sh{} from
# hooks, so only bundle the ones that are useful without a shell.
cp -R "$SRC_DIR/rc/filetype" "$RUNTIME/rc/"
# raku.kak credits GPL-3.0-or-later raku.nanorc. Omit it from both the
# embedded files and the autoload list until redistribution is clarified.
rm -f "$RUNTIME/rc/filetype/raku.kak"
mkdir -p "$RUNTIME/rc/tools"
for tool in comment menu jump; do cp "$SRC_DIR/rc/tools/$tool.kak" "$RUNTIME/rc/tools/"; done
find "$RUNTIME/rc" -type f ! -name '*.kak' -delete
python3 -I "$APP_DIR/scripts/prerender-sh.py" "$RUNTIME"/colors/*.kak

# No shell to `find` colorschemes at runtime, so list them in the docstring.
colorschemes="$(cd "$RUNTIME/colors" && ls *.kak | sed 's/\.kak$//' | tr '\n' ' ')"
sed "s/@COLORSCHEMES@/$colorschemes/" "$APP_DIR/wasm/kakrc" > "$RUNTIME/kakrc"
(
  cd "$RUNTIME"
  find rc -type f -name '*.kak' | sort | while read -r f; do
    printf 'try %%{ source "%%val{runtime}/%s" } catch %%{ echo -debug "Autoload: could not load %s: %%val{error}" }\n' "$f" "$f"
  done
  printf '\n# user configuration (written by the page from localStorage)\n'
  printf 'try %%{ source "%%val{config}/kakrc" }\n'
) >> "$RUNTIME/kakrc"

# 4. Link.
EXPORTS=main,kak_send,kak_tick,kak_exit_status,kak_bridge_open,kak_bridge_close,kak_bridge_keys,kak_bridge_paste,kak_bridge_resize,kak_bridge_replace,kak_bridge_select,kak_bridge_exec
COMMON_LINK=(
  $LINK_OPT -fwasm-exceptions
  -sMODULARIZE -sEXPORT_ES6 -sEXPORT_NAME=createKakoune -sEMIT_EMSCRIPTEN_LICENSE
  -sINVOKE_RUN=0 -sEXIT_RUNTIME=0 -sALLOW_MEMORY_GROWTH -sSTACK_SIZE=1MB
  -sENVIRONMENT=web,worker,node
  "-sEXPORTED_FUNCTIONS=_malloc,_free,_${EXPORTS//,/,_}"
  -sEXPORTED_RUNTIME_METHODS=callMain,ccall,FS,ENV,IDBFS,HEAP32,stringToNewUTF8 -lidbfs.js
  --embed-file "$RUNTIME@/kak/share/kak"
)
COMMON_OBJS=($(ls "$BUILD_DIR"/obj/*.o | grep -v '/shell_manager\.o$'))

em++ "${COMMON_OBJS[@]}" "$BUILD_DIR/obj/shell_manager.o" -o "$OUT_DIR/kak.mjs" "${COMMON_LINK[@]}"

# Any export can reach ShellManager::eval (any key can run a hook), so all of
# them may suspend.
em++ "${COMMON_OBJS[@]}" "$BUILD_DIR/obj-shell/shell_manager.o" -o "$SHELL_OUT_DIR/kak.mjs" "${COMMON_LINK[@]}" \
  -sJSPI "-sJSPI_EXPORTS=$EXPORTS" \
  '-sDEFAULT_LIBRARY_FUNCS_TO_INCLUDE=$UTF8ToString,$stringToNewUTF8'

ls -lh "$OUT_DIR"/kak.* "$SHELL_OUT_DIR"/kak.*
