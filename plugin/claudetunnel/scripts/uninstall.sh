#!/usr/bin/env bash
# Removes the LaunchAgent installed by scripts/install.sh. Keys and the registered handle are kept.
# The plugin's MCP servers are removed by uninstalling the plugin.
#
#   scripts/uninstall.sh <handle>

set -euo pipefail

HANDLE="${1:-}"
if [[ -z "$HANDLE" ]]; then
  echo "usage: scripts/uninstall.sh <handle>" >&2
  exit 1
fi

AGENT="com.claudetunnel.daemon.$HANDLE"
PLIST="$HOME/Library/LaunchAgents/$AGENT.plist"

if [[ -f "$PLIST" ]]; then
  launchctl bootout "gui/$(id -u)/$AGENT" >/dev/null 2>&1 || true
  rm -f "$PLIST"
  echo "removed LaunchAgent $AGENT"
else
  echo "no LaunchAgent for $HANDLE"
fi

echo "keys kept in the Keychain and the state file under ${CLAUDETUNNEL_HOME:-$HOME/.claudetunnel}"
