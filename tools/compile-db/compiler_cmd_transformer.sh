#!/bin/sh
# Make a compile_commands.json from a gcc build clang-ready:
#   tools/compile-db/compiler_cmd_transformer.sh --compiler gcc raw_compile_commands.json --out new_compile_commands.json --check
# It finds clang on its own (--clang PATH names another one).
# Needs Node.js 20+ and a built checkout (npm install && npm run compile). --help lists the options.
here=$(cd "$(dirname "$0")/../.." && pwd)
js="$here/out/src/cli/compilerCmdTransformer.js"
if [ ! -f "$js" ]; then
  echo "compiler_cmd_transformer: build the checkout first: cd $here && npm install && npm run compile" >&2
  exit 2
fi
exec node "$js" "$@"
