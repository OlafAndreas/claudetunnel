#!/usr/bin/env bash
# Removes the LaunchAgent and the Claude Code MCP entry installed by scripts/install.sh.
# Keys and the registered handle are kept: the state file is not touched.
#
#   scripts/uninstall.sh <handle> [--watch-dir DIR]

set -euo pipefail

HANDLE=""
WATCH_DIR="$HOME/Documents/Projects/ClaudeTunnel-watcher"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --watch-dir) WATCH_DIR="$2"; shift 2 ;;
    -*) echo "unknown option: $1" >&2; exit 1 ;;
    *) HANDLE="$1"; shift ;;
  esac
done
if [[ -z "$HANDLE" ]]; then
  echo "usage: scripts/uninstall.sh <handle> [--watch-dir DIR]" >&2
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

if [[ -d "$WATCH_DIR" ]] && (cd "$WATCH_DIR" && claude mcp remove claudetunnel --scope project >/dev/null 2>&1); then
  echo "removed watcher entry from $WATCH_DIR (project scope)"
else
  echo "no watcher entry in $WATCH_DIR"
fi

echo "keys kept at ${CLAUDETUNNEL_HOME:-$HOME/.claudetunnel}/$HANDLE.json"
