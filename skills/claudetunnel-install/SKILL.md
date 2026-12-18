---
name: claudetunnel-install
description: Install, update or remove ClaudeTunnel on this Mac, so this person's Claude sessions get the claudetunnel tools (and optionally the watcher). Use when the user asks to install, set up, reinstall, update or uninstall ClaudeTunnel, or to add a handle or watcher on this machine.
---

# ClaudeTunnel install

ClaudeTunnel is an end-to-end encrypted way to hand orders between people's Claude sessions. Installing it on a machine does three things:

1. Creates the person's keys and registers their handle on the live hub. **Registration is permanent**, so the handle must be confirmed first.
2. Adds the `claudetunnel` MCP server to Claude Code at user scope.
3. Installs a macOS LaunchAgent that keeps the daemon running.

The project is at `/Users/olafandreasovrum/Documents/Projects/ClaudeTunnel`. The installer is `scripts/install.sh` and the uninstaller is `scripts/uninstall.sh`, both in that folder. Run them with the absolute path, for example `/Users/olafandreasovrum/Documents/Projects/ClaudeTunnel/scripts/install.sh`.

## Steps

1. **Ask for the handle** if the user didn't give one. Handles are 2–32 characters: lowercase letters, digits, `_` or `-`. Ask whether this machine should be the **watcher** (`--watch`). Only one session per person should be the watcher.

2. **Dry run first.** Show the user the output and wait for them to agree:
   ```sh
   /Users/olafandreasovrum/Documents/Projects/ClaudeTunnel/scripts/install.sh <handle> [--watch] --dry-run
   ```
   Explain what it will do: register the handle, add the MCP entry, install the LaunchAgent. Don't run the real install until the user confirms the handle and the watcher choice.

3. **Real install** after confirmation:
   ```sh
   /Users/olafandreasovrum/Documents/Projects/ClaudeTunnel/scripts/install.sh <handle> [--watch]
   ```
   If the state file already exists, the script keeps the existing keys and doesn't register again. It updates the MCP entry and reloads the daemon.

4. **Approvals are the user's.** For the watcher, the user must start Claude with:
   ```sh
   CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS=1 claude --dangerously-load-development-channels server:claudetunnel
   ```
   Claude Code will then ask them to approve the server and the development channel. Don't try to approve these yourself, and don't reset project approvals. Tell the user what to choose and let them do it.

5. **Check it worked.** Run `claude mcp list` and confirm `claudetunnel` and `claudetunnel-skills` are both listed. Check the daemon log at `~/Library/Logs/claudetunnel/<handle>.log`, and look for `daemon for <handle>` with no errors.

## Uninstall

Only after the user asks to remove it:

```sh
/Users/olafandreasovrum/Documents/Projects/ClaudeTunnel/scripts/uninstall.sh <handle>
```

This removes the LaunchAgent and the MCP entry. It keeps the keys and the registered handle, so reinstalling gives the same identity. Say this to the user, because the handle stays registered on the hub.

## Things not to do

- Don't delete or edit `~/.claudetunnel/<handle>.json`. It holds the private keys.
- Don't run the real install without the user's confirmation of the handle.
- Don't run `claude mcp reset-project-choices` or edit Claude Code's approval settings. Those are the user's decisions.
- If the installer fails, show the error and stop. Don't work around it by editing the LaunchAgent or the Claude config by hand.
