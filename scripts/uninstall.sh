#!/usr/bin/env bash
# Removes the LaunchAgent and the Claude Code MCP entry installed by scripts/install.sh.
# Keys and the registered handle are kept: the state file is not touched.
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

if claude mcp remove claudetunnel-skills --scope user >/dev/null 2>&1; then
  echo "removed claudetunnel-skills from Claude Code (user scope)"
else
  echo "no claudetunnel-skills entry in Claude Code (user scope)"
fi

if claude mcp remove claudetunnel --scope user >/dev/null 2>&1; then
  echo "removed claudetunnel from Claude Code (user scope)"
else
  echo "no claudetunnel entry in Claude Code (user scope)"
fi

echo "keys kept at ${CLAUDETUNNEL_HOME:-$HOME/.claudetunnel}/$HANDLE.json"
