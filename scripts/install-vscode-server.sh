#!/usr/bin/env bash
# Build CSA Inspector from this checkout and install it on this machine: into the
# VS Code Server when there is one (so it runs here over Remote-SSH), otherwise
# into the local VS Code (the `code` command). Run it again after `git pull` to update.
#
#   scripts/install-vscode-server.sh
#
# Needs Node.js 20+ and npm. On an SSH host that VS Code has never connected to
# there is no server yet: connect once, then run this again (or use
# "Extensions: Install from VSIX..." in the Remote-SSH window).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

npm ci --no-audit --no-fund
npm run package   # compiles, and gives each commit its own version (scripts/package.js)
vsix="$PWD/csa-inspector.vsix"

# Inside a VS Code integrated terminal, `code` talks to the server directly. A
# terminal kept across a window reload still names the old window's socket, and
# `code` then fails: fall through to the server's own CLI.
if [ -n "${VSCODE_IPC_HOOK_CLI:-}" ] && command -v code >/dev/null 2>&1; then
  if code --install-extension "$vsix" --force; then
    echo "Installed $vsix. Reload the VS Code window (Developer: Reload Window)."
    exit 0
  fi
  echo "This terminal's \`code\` can't reach VS Code (opened before a window reload?): using the server's own CLI." >&2
fi

# Otherwise use the newest installed server's own CLI.
server="$(ls -t "$HOME"/.vscode-server/cli/servers/*/server/bin/code-server "$HOME"/.vscode-server/bin/*/bin/code-server 2>/dev/null | head -1 || true)"
if [ -n "$server" ]; then
  "$server" --install-extension "$vsix" --force
  echo "Installed $vsix with $server. Reload the VS Code window (Developer: Reload Window)."
elif command -v code >/dev/null 2>&1; then
  # No server: this is the machine VS Code itself runs on.
  code --install-extension "$vsix" --force
  echo "Installed $vsix into the local VS Code. Reload its windows."
else
  echo "Built $vsix, but no VS Code Server was found in ~/.vscode-server."
  echo "Connect to this machine with Remote-SSH once, then run this script again,"
  echo "or run \"Extensions: Install from VSIX...\" in the Remote-SSH window and pick the file."
fi
