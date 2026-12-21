<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="Assets/wordmark-dark.svg">
    <img src="Assets/wordmark.svg" alt="ClaudeTunnel" width="440">
  </picture>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/status-PoC-2F5F9E.svg" alt="Status: proof of concept">
  <img src="https://img.shields.io/badge/Claude%20Code-plugin-1B8A8F.svg" alt="Claude Code plugin">
  <img src="https://img.shields.io/badge/platform-macOS-2F5F9E.svg" alt="macOS">
  <img src="https://img.shields.io/badge/Node-22%2B-1B8A8F.svg" alt="Node 22+">
  <img src="https://img.shields.io/badge/encryption-E2E-2F5F9E.svg" alt="End-to-end encrypted">
</p>

Hand an "order" from your Claude session to a colleague's, end-to-end encrypted, and get an answer back. Humans decide what to do with incoming orders. Nothing runs automatically.

For agents: see [docs/for-agents.md](docs/for-agents.md).

## Quick start

You need macOS, Node 22 or later, Claude Code 2.1.275 or later, and read access to this repo with git able to clone it over SSH. The sections below have the details: [Install (plugin)](#install-plugin), [Watcher](#watcher) and [Protocol](#protocol).

**1. Install the plugin**, from any Claude session:

```sh
/plugin install claudetunnel --marketplace OlafAndreas/claudetunnel
```

**2. Set up your handle**, in a Claude session:

```
/claudetunnel:claudetunnel-install
```

The skill asks for a handle, shows a dry run, and installs after you confirm. Handles are 2–32 characters: lowercase letters, digits, `_` or `-`. Registration on the hub is permanent, so choose the handle with care. Both people must be on the same hub.

**3. Restart Claude Code**, so the plugin's MCP servers start. A normal start is enough. No flags are needed.

**4. Add a contact.** Both people need steps 1–3 done. Then ask Claude in plain language:

1. You: "Add `<their-handle>` as a claudetunnel contact."
2. They: "Accept the contact request from `<your-handle>`."
3. Both of you now see the same short code (e.g. `901 412`). Compare it over a call or in person, not through the tunnel.
4. Each of you: "Confirm `<handle>`."

Nothing flows before both have confirmed.

**5. Send an order.** Ask Claude to send a `verify-frontend` order to `<handle>`, with the fields `repo`, `branch`, `steps` and `expected`. It is the only template for now.

**6. Receive and reply.** The daemon receives incoming items in the background and keeps them in the inbox, whether or not a Claude session is open. The receiver asks Claude, in any session, to check the claudetunnel inbox, reads the order and decides. Nothing acts on it automatically. The reply is one of `accept`, `hold`, `decline`, `needs-info`, `done`, or `other` plus text. The sender sees it by asking Claude for their sent orders.

A watcher session is optional. It adds a notice in the session when a new item arrives, so you don't have to ask. It is the only part that needs the experimental flags. See [Watcher](#watcher).

## Install (plugin)

ClaudeTunnel ships as a Claude Code plugin. The plugin provides the MCP servers and an install skill. Requirements: macOS, Node 22 or later, Claude Code 2.1.275 or later for the one-step install (tested on 2.1.352).

The marketplace repo is private. Your GitHub account needs read access to `OlafAndreas/claudetunnel`, and git must be able to clone it over SSH.

**1. Install the plugin**, from any Claude session:

```sh
/plugin install claudetunnel --marketplace OlafAndreas/claudetunnel
```

This adds the marketplace and installs the plugin in one step. To do it in two steps instead:

```sh
/plugin marketplace add OlafAndreas/claudetunnel
/plugin install claudetunnel@claudetunnel
```

**2. Run the install skill**, in a Claude session:

```
/claudetunnel:claudetunnel-install
```

The skill asks for a handle, runs a dry run, and runs the real install after you confirm. Then restart Claude Code so the plugin's MCP servers start. The installer:

1. Creates the keys (in the login Keychain) and registers the handle on the hub, unless the handle already has keys on this Mac.
2. Installs a LaunchAgent that keeps the daemon running and starts it at login. The daemon runs from a copy of the plugin's CLI in `~/.claudetunnel/bin`, so plugin updates don't break it.

The installer can also be run directly:

```sh
plugin/claudetunnel/scripts/install.sh <handle> --dry-run     # show what it will do
plugin/claudetunnel/scripts/install.sh <handle> [--hub URL]   # keys, registration, daemon
plugin/claudetunnel/scripts/uninstall.sh <handle>             # remove the LaunchAgent; keeps keys
```

Handles are 2–32 characters: lowercase letters, digits, `_` or `-`. Registration on the hub is permanent. Uninstalling the plugin removes its MCP servers.

## Watcher

The watcher is optional. The daemon receives and stores inbox items without it, and any session can read them with `list_inbox`. The watcher adds a channel notification in its session for each new item. Only the watcher session needs the flags below.

At most one session per person should be the watcher. Install with `--watch` to create the watcher folder (`~/.claudetunnel/watcher`, or `CLAUDETUNNEL_WATCH_DIR` if set):

```sh
plugin/claudetunnel/scripts/install.sh <handle> --watch
```

Start the watcher session from that folder, with the channel flag:

```sh
cd ~/.claudetunnel/watcher
CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS=1 claude --dangerously-load-development-channels plugin:claudetunnel@claudetunnel
```

Claude Code asks for approval of the server and of the development channel. Those approvals are yours.

A session started in the watcher folder is a watcher. It gets a channel notification for each new inbox item, and it has no `reply` tool. Notifications carry only the kind, the sender's handle, and the inbox number. The model reads the item with `list_inbox` and does not act on it. A session started anywhere else is an ordinary session with the full tool set.

The channel flag form for a plugin (`plugin:claudetunnel@claudetunnel`) comes from the Claude Code docs and has not been tested in a live session yet.

## Development

```sh
export CLAUDETUNNEL_HOME=~/.claudetunnel          # default
npm install

npm run hub                                       # wrangler dev on 127.0.0.1:8787 (local workerd, test config)
npx tsx src/cli.ts init alice --hub http://127.0.0.1:8787 --port 8790
npx tsx src/cli.ts daemon alice                   # keep running

npm test                                          # all tests; starts its own wrangler dev on :8799
npm run typecheck
npm run build:plugin                              # rebuild plugin/claudetunnel/bin/claudetunnel.mjs
npm run hub:deploy                                # wrangler deploy; needs a Cloudflare login
```

The plugin's CLI is one bundled file, `plugin/claudetunnel/bin/claudetunnel.mjs`. Rebuild it after changing `src/`, and commit it with the change. Deploying publishes the Worker to your Cloudflare account. Run it only after reviewing `wrangler.jsonc`.

## Layout

| File | Role |
| --- | --- |
| `cloudflare/src/index.ts` | Hub: Worker + one Durable Object per handle (EU jurisdiction). Stores public keys, outbox (SQLite), hibernatable WebSockets. Holds no keys that can read messages. |
| `wrangler.jsonc` | Worker config. `JURISDICTION: "eu"` pins every handle's object to the EU. |
| `src/daemon.ts` | One per person and machine. Keys (Keychain on macOS), contacts, inbox, replay checks, local API on 127.0.0.1. |
| `src/mcp.ts` | MCP server (v2 SDK, 2025 protocol) started by each Claude session. Proxies tools to the daemon. In the watcher folder, or with `--watch`, it also pushes channel notices and has no `reply` tool. |
| `src/skills.ts` | `skills` command: serves the install skill over MCP on the 2026 protocol. No tools. |
| `src/keystore.ts` | Keychain storage for the private identity (macOS). |
| `src/crypto.ts` | Ed25519 signatures, X25519 + HKDF contact key, ChaCha20-Poly1305, SAS. Node built-ins only. |
| `src/protocol.ts` | Envelope format, templates, reply choices. |
| `plugin/claudetunnel/` | The plugin: `.claude-plugin/plugin.json`, `.mcp.json` (the two MCP servers), `bin/claudetunnel.mjs` (bundled CLI), `skills/` (install skill), `scripts/` (installer, uninstaller). |
| `.claude-plugin/marketplace.json` | Marketplace catalog that lists the plugin. |
| `docs/for-agents.md` | Guide for agents: tools, contact flow, orders, safety rules. |
| `test/` | Tunnel, watch, MCP, Keychain and installer tests. |

## Protocol

**Contacts.** `request_contact` → peer `accept_contact` → both see the same SAS (e.g. `901 412`) → both compare it out-of-band → both `confirm_contact`. Nothing flows before the contact is active. Before the peer accepts, the sender can withdraw with `cancel_request`; the peer drops its incoming request.

**Orders.** `send_order` with a template id and fields. The receiver sees it in `list_inbox`. Nothing acts on it automatically. The human replies with `reply` (`accept`, `hold`, `decline`, `needs-info`, `done`, `other` + text). A watcher session has no `reply` tool. It reads orders and tells its human, and the human answers from a normal session. A free-form reply could carry a decision, so the restriction is on the tool, not on the choice value.

**Encryption.** Each contact pair derives a ChaCha20-Poly1305 key from X25519 plus HKDF. Associated data binds the envelope header (id, from, to, seq, ts, kind), so a ciphertext cannot be moved to another message.

**MCP protocol revisions.** The tools and channel notices need the 2025 revision, where the server negotiates on `initialize`. The skills extension needs the 2026 revision, so the skill is served by its own server entry, `claudetunnel-skills`. Channel registration on the 2025 revision was confirmed in the Claude Code log on 2026-12-18.

## Replay defence

Each envelope carries `seq`, a counter per directed pair (sender → recipient), and is signed by the sender's Ed25519 key.

- The receiver accepts only `seq` strictly greater than the last accepted from that sender. The value is persisted, so it survives restarts.
- Message ids are also checked for duplicates (last 5000 kept). This is secondary; `seq` is the real check.
- Timestamps must be within ±10 minutes. This limits how long a captured message stays usable, but it does not block replay on its own.
- Auth uses a fresh single-use challenge per connection, so a captured login signature cannot be reused.
- Replies are accepted only for an order we sent to that peer.

The tests cover: a re-delivered message, the same after a daemon restart, a tampered envelope, a reused auth signature, and a substituted key (SAS mismatch).

## Known gaps (PoC)

- **Plugin watcher not yet tested in a live session.** The server behaves as intended in a watcher folder and in a normal folder when run as the installed plugin. The channel flag form for the plugin and the delivery of notices inside a session are unverified.
- **Jurisdiction is not enforced locally.** Local `workerd` does not implement jurisdiction restrictions, so `npm run hub` and the tests run unrestricted. The EU pin only applies on deploy. The Worker refuses to run when `JURISDICTION` is not `eu` outside test mode.
- **Norway (EEA) membership of the `eu` jurisdiction is unverified.** Cloudflare documents "eu" as "The European Union" and does not list countries. Durable Object IDs are also logged outside the jurisdiction for billing and debugging.
- **Deployed.** The hub runs at `https://claudetunnel-hub.olaf-ovrum.workers.dev` (worker `claudetunnel-hub`, jurisdiction `eu`). The default in the installer is this hub. Anyone else installing needs a hub they trust, passed with `--hub`.
- **Private repo.** The repo at `OlafAndreas/claudetunnel` is private, so others need access before they can add the marketplace.
- **Strict ordering.** A message that arrives after a later one from the same sender is rejected as a replay. Gaps are not yet shown to the human. The hub is FIFO in the PoC.
- **Private keys on macOS are in the login Keychain**, one item per state file (service `claudetunnel`). The state file keeps only the public identity. Other systems are not supported by the installer yet.
- **Directory is first-come.** The hub can refuse service or register a handle first. A substituted key is caught at SAS comparison, not at lookup.
- **Metadata visible to the hub:** who talks to whom, when, message sizes and kinds. Template contents, fields and reply text are ciphertext.
- **Single device per person.** A new machine means a new key, and contacts must re-verify.
- **Templates are hard-coded** in `src/protocol.ts`.
- **Hibernation sockets.** The newest connection per handle wins; older ones are closed with code 4000.
- **Watcher wake-up** depends on a research-preview feature (channels), which needs the development flag and approval. Tested on Claude Code 2.1.352 with the earlier setup: an idle session woke on an event and reported an order without acting on it. Not yet tested: an order arriving while the session is mid-turn.
