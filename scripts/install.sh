#!/usr/bin/env bash
# One-command install for a person's machine (macOS).
#
#   scripts/install.sh <handle> [--hub URL] [--port N] [--watch] [--dry-run]
#
# Does three things:
#   1. Creates the handle's keys and registers it on the hub (once; skipped if the state exists).
#   2. Adds the MCP server to Claude Code at user scope, so every session has the tools.
#   3. Installs a LaunchAgent that keeps the daemon running and starts it at login.
#
# With --watch, the MCP server also pushes channel notices. Start that session with:
#   CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS=1 claude --dangerously-load-development-channels server:claudetunnel

set -euo pipefail

HUB_DEFAULT="https://claudetunnel-hub.olaf-ovrum.workers.dev"
HANDLE=""
HUB="$HUB_DEFAULT"
PORT="8790"
WATCH=0
DRY=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --hub) HUB="$2"; shift 2 ;;
    --port) PORT="$2"; shift 2 ;;
    --watch) WATCH=1; shift ;;
    --dry-run) DRY=1; shift ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    -*) echo "unknown option: $1" >&2; exit 1 ;;
    *) HANDLE="$1"; shift ;;
  esac
done

if [[ -z "$HANDLE" ]]; then
  echo "usage: scripts/install.sh <handle> [--hub URL] [--port N] [--watch] [--dry-run]" >&2
  exit 1
fi
if [[ ! "$HANDLE" =~ ^[a-z0-9_-]{2,32}$ ]]; then
  echo "handle must be 2-32 characters: a-z, 0-9, _ or -" >&2
  exit 1
fi
if [[ "$(uname)" != "Darwin" ]]; then
  echo "this installer sets up a macOS LaunchAgent; on other systems run: npx tsx src/cli.ts daemon $HANDLE" >&2
  exit 1
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TSX="$ROOT/node_modules/.bin/tsx"
CLI="$ROOT/src/cli.ts"
STATE_HOME="${CLAUDETUNNEL_HOME:-$HOME/.claudetunnel}"
STATE="$STATE_HOME/$HANDLE.json"
AGENT="com.claudetunnel.daemon.$HANDLE"
PLIST="$HOME/Library/LaunchAgents/$AGENT.plist"
LOG_DIR="$HOME/Library/Logs/claudetunnel"

run() {
  if [[ $DRY -eq 1 ]]; then
    echo "[dry-run] $*"
  else
    "$@"
  fi
}

# Dependencies
if [[ ! -x "$TSX" ]]; then
  run bash -c "cd '$ROOT' && npm install"
fi

# 1. Keys and registration
if [[ -f "$STATE" ]]; then
  echo "state exists, not re-initialising: $STATE"
else
  run "$TSX" "$CLI" init "$HANDLE" --hub "$HUB" --port "$PORT"
fi

# 2. MCP server in Claude Code, user scope. Remove first so re-running updates the entry.
MCP_ARGS=("$TSX" "$CLI" mcp "$HANDLE")
[[ $WATCH -eq 1 ]] && MCP_ARGS+=(--watch)
run claude mcp remove claudetunnel --scope user >/dev/null 2>&1 || true
run claude mcp add --scope user claudetunnel -e "CLAUDETUNNEL_HOME=$STATE_HOME" -- "${MCP_ARGS[@]}"
# Skills run on their own entry: the skills extension needs the 2026 protocol, the tools and channels the 2025 one.
run claude mcp remove claudetunnel-skills --scope user >/dev/null 2>&1 || true
run claude mcp add --scope user claudetunnel-skills -- "$TSX" "$CLI" skills

# 3. Daemon as a LaunchAgent: starts at login, restarts if it exits
mkdir -p "$LOG_DIR" "$HOME/Library/LaunchAgents"
PLIST_BODY=$(cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$AGENT</string>
  <key>ProgramArguments</key>
  <array>
    <string>$TSX</string>
    <string>$CLI</string>
    <string>daemon</string>
    <string>$HANDLE</string>
  </array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>CLAUDETUNNEL_HOME</key><string>$STATE_HOME</string>
    <key>PATH</key><string>$(dirname "$(command -v node)"):/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$LOG_DIR/$HANDLE.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/$HANDLE.log</string>
</dict>
</plist>
EOF
)

if [[ $DRY -eq 1 ]]; then
  echo "[dry-run] write $PLIST:"
  echo "$PLIST_BODY" | sed 's/^/    /'
  echo "[dry-run] launchctl bootout + bootstrap gui/$(id -u) $PLIST"
else
  [[ -f "$PLIST" ]] && launchctl bootout "gui/$(id -u)/$AGENT" >/dev/null 2>&1 || true
  printf '%s\n' "$PLIST_BODY" > "$PLIST"
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
fi

echo
if [[ $DRY -eq 1 ]]; then echo "dry run: nothing was changed"; exit 0; fi
echo "installed for $HANDLE"
echo "  daemon:   LaunchAgent $AGENT (log: $LOG_DIR/$HANDLE.log)"
echo "  MCP:      claudetunnel in Claude Code (user scope)"
if [[ $WATCH -eq 1 ]]; then
  echo "  watcher:  start Claude with"
  echo "            CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS=1 claude --dangerously-load-development-channels server:claudetunnel"
fi
echo "Uninstall with: scripts/uninstall.sh $HANDLE"
