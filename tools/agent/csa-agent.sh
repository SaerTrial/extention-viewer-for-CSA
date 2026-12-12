#!/bin/sh
# Ask the CSA Inspector agent a question about the project in the current folder:
#   export CSA_AGENT_BASE_URL=https://api.deepseek.com CSA_AGENT_MODEL=deepseek-flash
#   read -rs CSA_AGENT_API_KEY && export CSA_AGENT_API_KEY    # the key, not echoed nor kept in the history
#   tools/agent/csa-agent.sh --file src/taint_flow.c --function lookup_row "Why is there no warning?"
# Needs Node.js 20+ and a built checkout (npm install && npm run compile). --help lists the options.
here=$(cd "$(dirname "$0")/../.." && pwd)
js="$here/out/src/cli/agent.js"
if [ ! -f "$js" ]; then
  echo "csa-agent: build the checkout first: cd $here && npm install && npm run compile" >&2
  exit 2
fi
exec node "$js" "$@"
