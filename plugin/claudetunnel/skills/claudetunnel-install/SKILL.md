---
name: claudetunnel-install
description: Install, update or remove ClaudeTunnel on this Mac, so this person's Claude sessions get the claudetunnel tools. Use when the user asks to install, set up, reinstall, update or uninstall ClaudeTunnel, or to add a handle on this machine.
---

# ClaudeTunnel install

ClaudeTunnel is an end-to-end encrypted way to hand orders between people's Claude sessions. This plugin provides the MCP servers and this skill. Installing on a Mac does two things:

1. Creates the person's keys (in the login Keychain) and registers their handle on the hub. **Registration is permanent**, so the handle must be confirmed first.
2. Installs a macOS LaunchAgent that keeps the daemon running.

The plugin's MCP servers are already available once the plugin is installed. The installer does not add MCP entries.

## Finding the installer

The installer is `scripts/install.sh` in this plugin's folder, the folder that contains `.claude-plugin/plugin.json`. If you can't find it, search under `~/.claude/plugins` for `scripts/install.sh` in a folder named `claudetunnel`. Use the absolute path in every command below.

## Steps

1. **Ask for the handle** if the user didn't give one. Handles are 2–32 characters: lowercase letters, digits, `_` or `-`. Ask which hub to use if the user has been given one, and pass it with `--hub <url>`.

2. **Dry run first.** Show the user the output and wait for them to agree:
   ```sh
   <plugin>/scripts/install.sh <handle> [--hub <url>] --dry-run
   ```
   Explain what it will do: create the keys and register the handle, install the LaunchAgent. Don't run the real install until the user confirms the handle.

3. **Real install** after confirmation:
   ```sh
   <plugin>/scripts/install.sh <handle> [--hub <url>]
   ```
   If the handle already has keys on this Mac, the script keeps them and doesn't register again.

4. **Check it worked.** Run `claude mcp list` and confirm the `claudetunnel` and `claudetunnel-skills` servers from this plugin are listed. Check the daemon log at `~/Library/Logs/claudetunnel/<handle>.log`, and look for `daemon for <handle>` with no errors.

## Watcher

Only one session per person should be the watcher. Ask the user whether this Mac should have one. If yes, pass `--watch` to the installer. It creates a watcher folder, and the installer prints the command that starts the watcher session from that folder. Claude Code asks the user to approve the server and the development channel. Those approvals are the user's; tell them what to choose and don't approve anything yourself.

## Uninstall

Only after the user asks to remove it:

```sh
<plugin>/scripts/uninstall.sh <handle>
```

This removes the LaunchAgent. It keeps the keys and the registered handle, so reinstalling gives the same identity. Say this to the user, because the handle stays registered on the hub. To remove the MCP servers, the user uninstalls the plugin.

## Things not to do

- Don't read, print or copy the private keys. They are in the Keychain under service `claudetunnel`, or in `~/.claudetunnel/<handle>.json` on other systems.
- Don't run the real install without the user's confirmation of the handle.
- Don't edit Claude Code's approval settings. Those are the user's decisions.
- If the installer fails, show the error and stop. Don't work around it by editing the LaunchAgent or the Claude config by hand.
