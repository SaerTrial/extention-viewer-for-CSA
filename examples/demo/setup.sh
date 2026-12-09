#!/usr/bin/env bash
# Set up the CSA Inspector demo project.
#
#   examples/demo/setup.sh [--clang /path/to/clang] [TARGET_DIR]
#
# Copies the demo to TARGET_DIR (default: ./csa-inspector-demo), writes a
# compile_commands.json with absolute paths, and writes .vscode/settings.json
# (which clang to use) and .vscode/csa-inspector.json (demo analyzer options).
# Existing .vscode files are kept unless --clang is given (settings.json) or
# --force is given (both); example files new to csa-inspector.json get their
# entry added, with the checker names of the clang settings.json is set to.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
clang="${CSA_CLANG:-}"
target=""
force=0
while [ $# -gt 0 ]; do
  case "$1" in
    --clang) clang="$2"; explicit_clang=1; shift 2 ;;
    --force) force=1; shift ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) target="$1"; shift ;;
  esac
done
target="${target:-$PWD/csa-inspector-demo}"

# Pick a clang: --clang, $CSA_CLANG, the one a demo that is already there is set to
# (the checker names below must be this clang's), `clang`, then the newest clang-NN on PATH.
if [ -z "$clang" ] && [ -f "$target/.vscode/settings.json" ]; then
  saved="$(sed -n 's/.*"csaInspector\.clangPath"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$target/.vscode/settings.json" | head -1)"
  case "$saved" in
    */*) ;;
    ?*) saved="$(command -v "$saved" 2>/dev/null || true)" ;;
  esac
  if [ -n "$saved" ] && "$saved" --version >/dev/null 2>&1; then clang="$saved"; fi
fi
if [ -z "$clang" ]; then
  if command -v clang >/dev/null 2>&1; then
    clang="$(command -v clang)"
  else
    clang="$(compgen -c clang- | grep -E '^clang-[0-9]+$' | sort -t- -k2 -n | tail -1 || true)"
    [ -n "$clang" ] && clang="$(command -v "$clang")"
  fi
fi
if [ -z "$clang" ] || ! "$clang" --version >/dev/null 2>&1; then
  echo "error: no working clang found; pass --clang /path/to/clang" >&2
  exit 1
fi
clang="$(cd "$(dirname "$clang")" && pwd)/$(basename "$clang")"
version="$("$clang" --version | head -1)"
major="$(echo "$version" | grep -oE 'version [0-9]+' | grep -oE '[0-9]+' || true)"

# clang-extdef-mapping (for the CTU index): next to clang, then on PATH.
extdef=""
for cand in "$(dirname "$clang")/clang-extdef-mapping" "$(dirname "$clang")/clang-extdef-mapping-$major" \
            "$(command -v "clang-extdef-mapping-$major" 2>/dev/null || true)" "$(command -v clang-extdef-mapping 2>/dev/null || true)"; do
  if [ -n "$cand" ] && [ -x "$cand" ]; then extdef="$cand"; break; fi
done

# Checker names differ between clang versions: look them up in this clang's own list.
checker_list="$("$clang" -cc1 -analyzer-checker-help 2>/dev/null || true; "$clang" -cc1 -analyzer-checker-help-alpha 2>/dev/null || true)"
has_checker() {
  grep -qE "^ +$(printf '%s' "$1" | sed 's/\./\\./g')( |\$)" <<<"$checker_list"
}

# The taint checker. Up to clang 18 alpha.security.taint.TaintPropagation tracks the taint and
# reports. Since clang 19 that name only tracks, and GenericTaint, which turns it on, reports.
taint="alpha.security.taint.TaintPropagation"
for name in optin.taint.GenericTaint alpha.security.taint.GenericTaint; do
  if has_checker "$name"; then taint="$name"; break; fi
done

# The array bound checker was renamed (alpha.security.ArrayBoundV2 -> security.ArrayBound).
bounds="alpha.security.ArrayBoundV2"
if has_checker security.ArrayBound; then bounds="security.ArrayBound"; fi

# Can this clang dump the exploded graph? Release builds of clang 14 and older can't.
probe="$(mktemp -d)"
printf 'int f(int x) { return x + 1; }\n' > "$probe/p.c"
egraph="yes"
if ! "$clang" --analyze -Xclang -analyzer-checker=core -Xclang "-analyzer-dump-egraph=$probe/p.dot" \
     -o "$probe/p.plist" "$probe/p.c" >/dev/null 2>&1 || [ ! -s "$probe/p.dot" ]; then
  egraph="no: this clang can't dump it (use clang 15+ or a build with assertions)"
fi
rm -rf "$probe"

mkdir -p "$target"
target="$(cd "$target" && pwd)"
if [ "$target" != "$here" ]; then
  cp -R "$here/src" "$here/include" "$here/third_party" "$here/Makefile" "$here/README.md" "$target/"
fi

# compile_commands.json with absolute paths.
{
  echo "["
  first=1
  for f in "$target"/src/*.c "$target"/src/*.cpp "$target"/src/*/*.cpp; do
    [ -e "$f" ] || continue
    rel="${f#"$target"/}"
    case "$f" in
      */gaps*.cpp) args="\"c++\", \"-std=c++20\"" ;;
      *.cpp) args="\"c++\", \"-std=c++17\"" ;;
      *) args="\"cc\", \"-std=c11\"" ;;
    esac
    [ $first = 1 ] || echo ","
    first=0
    printf '  {"directory": "%s", "file": "%s", "arguments": [%s, "-Iinclude", "-Wall", "-O0", "-g", "-c", "%s", "-o", "%s.o"]}' \
      "$target" "$rel" "$args, \"-isystem\", \"third_party\"" "$rel" "${rel%.*}"
  done
  echo
  echo "]"
} > "$target/compile_commands.json"

mkdir -p "$target/.vscode"
if [ ! -e "$target/.vscode/settings.json" ] || [ "${explicit_clang:-0}" = 1 ] || [ $force = 1 ]; then
  cat > "$target/.vscode/settings.json" <<JSON
{
  "csaInspector.clangPath": "$clang",
  "csaInspector.extdefMappingPath": "${extdef:-clang-extdef-mapping}",
  "csaInspector.compileCommandsPath": "compile_commands.json"
}
JSON
fi
options="$target/.vscode/csa-inspector.json"
wanted="$(cat <<JSON
{
  "defaults": {
    "analyzerConfig": {}
  },
  "files": {
    "src/buffer.c": { "checkers": ["core", "unix.Malloc", "debug.ExprInspection"] },
    "src/taint.c": { "checkers": ["core", "$taint", "debug.TaintTest"] },
    "src/taint_flow.c": { "checkers": ["core", "$taint", "$bounds"] },
    "src/inspect.c": { "checkers": ["core", "debug.ExprInspection"] },
    "src/shapes.cpp": { "checkers": ["core", "cplusplus"] },
    "src/gaps.cpp": { "checkers": ["core", "cplusplus"] },
    "src/containers.cpp": {
      "checkers": ["core", "cplusplus", "alpha.cplusplus.IteratorRange", "alpha.cplusplus.InvalidatedIterator", "alpha.cplusplus.MismatchedIterator", "alpha.cplusplus.STLAlgorithmModeling"],
      "analyzerConfig": { "aggressive-binary-operation-simplification": "true" }
    },
    "src/stl.cpp": { "checkers": ["core", "cplusplus", "unix"] },
    "src/inheritance.cpp": { "checkers": ["core", "cplusplus", "optin.cplusplus.VirtualCall", "optin.cplusplus.UninitializedObject", "alpha.cplusplus.DeleteWithNonVirtualDtor"] }
  }
}
JSON
)"
added=""
if [ ! -e "$options" ] || [ $force = 1 ]; then
  printf '%s\n' "$wanted" > "$options"
elif command -v node >/dev/null 2>&1; then
  # What is saved there stays. Example files that have no entry yet get theirs.
  added="$(printf '%s' "$wanted" | node -e '
    const fs = require("fs");
    const want = JSON.parse(fs.readFileSync(0, "utf8"));
    const have = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    have.files = have.files || {};
    const added = Object.keys(want.files).filter((f) => !(f in have.files));
    for (const f of added) have.files[f] = want.files[f];
    if (added.length) fs.writeFileSync(process.argv[1], JSON.stringify(have, null, 2) + "\n");
    console.log(added.join(", "));
  ' "$options" 2>/dev/null)" || added=""
fi

cat <<MSG
CSA Inspector demo ready in $target
  clang:                $clang ($version)
  clang-extdef-mapping: ${extdef:-not found (needed only for the CTU index)}
  taint checker:        $taint
  exploded graph:       $egraph
${added:+  checkers added for:   $added
}
Open that folder in VS Code (over Remote-SSH if this machine is remote), open
src/buffer.c, put the cursor in fill_buffer and run "CSA Inspector: Inspect
Function at Cursor" (Ctrl+Alt+I, or Option+Cmd+I on a Mac).
MSG
