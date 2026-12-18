# ClaudeTunnel (PoC)

Hand an "order" from your Claude session to a colleague's, end-to-end encrypted, and get an answer back. Humans decide what to do with incoming orders. Nothing runs automatically.

For agents: see [docs/for-agents.md](docs/for-agents.md).

## Layout

| File | Role |
| --- | --- |
| `cloudflare/src/index.ts` | Hub: Worker + one Durable Object per handle (EU jurisdiction). Stores public keys, outbox (SQLite), hibernatable WebSockets. Holds no keys that can read messages. |
| `wrangler.jsonc` | Worker config. `JURISDICTION: "eu"` pins every handle's object to the EU. |
| `src/daemon.ts` | One per person and machine. Keys, contacts, inbox, replay checks, local API on 127.0.0.1. |
| `src/mcp.ts` | MCP server (v2 SDK, 2025 protocol) started by each Claude session. Proxies tools to the daemon. With `--watch`, pushes a channel notification per new inbox item. |
| `src/skills.ts` | `skills` command: serves `skills/` over MCP on the 2026 protocol. No tools. |
| `src/crypto.ts` | Ed25519 signatures, X25519 + HKDF contact key, ChaCha20-Poly1305, SAS. Node built-ins only. |
| `src/protocol.ts` | Envelope format, templates, reply choices. |
| `plugin/claudetunnel/skills/claudetunnel-install/SKILL.md` | Install skill, served by the `claudetunnel-skills` MCP entry. |
| `plugin/claudetunnel/scripts/install.sh`, `plugin/claudetunnel/scripts/uninstall.sh` | Install and remove the daemon (LaunchAgent) and both MCP entries on a Mac. |
| `docs/for-agents.md` | Guide for agents: tools, contact flow, orders, safety rules. |
| `test/tunnel.test.ts` | End-to-end flow plus replay, tamper, and auth-reuse attacks. |

## Run

```sh
export CLAUDETUNNEL_HOME=~/.claudetunnel          # default
npm install

npm run hub                                       # wrangler dev on 127.0.0.1:8787 (local workerd)
npx tsx src/cli.ts init alice --hub http://127.0.0.1:8787 --port 8790
npx tsx src/cli.ts init bob   --hub http://127.0.0.1:8787 --port 8791
npx tsx src/cli.ts daemon alice                   # keep running
npx tsx src/cli.ts daemon bob                     # keep running

npm test                                          # starts its own wrangler dev on :8799
npm run typecheck
npm run hub:deploy                                # wrangler deploy; needs a Cloudflare login
```

Deploying publishes the Worker to your Cloudflare account. Run it only after reviewing `wrangler.jsonc`.

## Install on a Mac

```sh
plugin/claudetunnel/scripts/install.sh <handle> --dry-run             # show what it will do
plugin/claudetunnel/scripts/install.sh <handle> [--watch] [--watch-dir DIR]   # create keys (first time), register the handle, install
plugin/claudetunnel/scripts/uninstall.sh <handle> [--watch-dir DIR]   # remove the LaunchAgent and the MCP entries; keeps keys
```

Handles are 2–32 characters: lowercase letters, digits, `_` or `-`. Registration on the hub is permanent.

The installer:
1. Creates the keys and registers the handle, unless the state file already exists.
2. Adds two MCP entries at user scope:
   - `claudetunnel`: the tools, on the 2025 protocol, which channel notices need.
   - `claudetunnel-skills`: the install skill, on the 2026 protocol. It runs as `/claudetunnel-skills:claudetunnel-install`.
3. Installs a LaunchAgent that keeps the daemon running.

With `--watch`, the installer also adds a project-scope `claudetunnel` entry with `--watch` in the watcher folder (default `~/Documents/Projects/ClaudeTunnel-watcher`, or `--watch-dir DIR`). Sessions started in that folder also load the user-scope `claudetunnel` entry, which has no `--watch`. Only the project entry registers channel notices, so only sessions started in that folder are watchers. The user-scope entry never has `--watch`.

Claude session MCP config, if you add the entries by hand (per person, points at their own handle):

```json
{ "mcpServers": {
  "claudetunnel": { "command": "npx", "args": ["tsx", "/path/to/ClaudeTunnel/src/cli.ts", "mcp", "alice"] },
  "claudetunnel-skills": { "command": "npx", "args": ["tsx", "/path/to/ClaudeTunnel/src/cli.ts", "skills"] }
} }
```

**Watcher session.** Exactly one session per person should run as the watcher, from the watcher folder. It gets a channel notification for each new inbox item and wakes up when one arrives. Start it with the channel flag (research preview):

```sh
cd ~/Documents/Projects/ClaudeTunnel-watcher
CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS=1 claude --dangerously-load-development-channels server:claudetunnel
```

Claude Code asks for approval of the server, and for the development channel, the first time.

Notifications carry only the kind, the sender's handle, and the inbox number. The model reads the item with `list_inbox` and does not act on it.

## Protocol

**Contacts.** `request_contact` → peer `accept_contact` → both see the same SAS (e.g. `901 412`) → both compare it out-of-band → both `confirm_contact`. Nothing flows before the contact is active. Before the peer accepts, the sender can withdraw with `cancel_request`; the peer drops its incoming request.

**Orders.** `send_order` with a template id and fields. The receiver sees it in `list_inbox`. Nothing acts on it automatically. The human replies with `reply` (`accept`, `hold`, `decline`, `needs-info`, `done`, `other` + text). A watcher session has no `reply` tool. It reads orders and tells its human, and the human answers from a normal session. A free-form reply could carry a decision, so the restriction is on the tool, not on the choice value.

**Encryption.** Each contact pair derives a ChaCha20-Poly1305 key from X25519 plus HKDF. Associated data binds the envelope header (id, from, to, seq, ts, kind), so a ciphertext cannot be moved to another message.

**MCP protocol revisions.** The tools and channel notices need the 2025 revision, where the server negotiates on `initialize`. The skills extension needs the 2026 revision, so it has its own entry (`skills`). Channel registration on the 2025 revision was confirmed in the Claude Code log on 2026-12-18.

## Replay defence

Each envelope carries `seq`, a counter per directed pair (sender → recipient), and is signed by the sender's Ed25519 key.

- The receiver accepts only `seq` strictly greater than the last accepted from that sender. The value is persisted, so it survives restarts.
- Message ids are also checked for duplicates (last 5000 kept). This is secondary; `seq` is the real check.
- Timestamps must be within ±10 minutes. This limits how long a captured message stays usable, but it does not block replay on its own.
- Auth uses a fresh single-use challenge per connection, so a captured login signature cannot be reused.
- Replies are accepted only for an order we sent to that peer.

The tests cover: a re-delivered message, the same after a daemon restart, a tampered envelope, a reused auth signature, and a substituted key (SAS mismatch).

## Known gaps (PoC)

- **Jurisdiction is not enforced locally.** Local `workerd` does not implement jurisdiction restrictions, so `npm run hub` and the tests run unrestricted. The EU pin only applies on deploy. The Worker refuses to run when `JURISDICTION` is not `eu` outside test mode.
- **Norway (EEA) membership of the `eu` jurisdiction is unverified.** Cloudflare documents "eu" as "The European Union" and does not list countries. Durable Object IDs are also logged outside the jurisdiction for billing and debugging.
- **Deployed.** The hub runs at `https://claudetunnel-hub.olaf-ovrum.workers.dev` (worker `claudetunnel-hub`, jurisdiction `eu`). Cancelling a request needs no hub change, because the hub doesn't check message kinds.
- **Strict ordering.** A message that arrives after a later one from the same sender is rejected as a replay. Gaps are not yet shown to the human. The hub is FIFO in the PoC.
- **Private keys on macOS are in the login Keychain**, one item per state file (service `claudetunnel`). The state file keeps only the public identity. Other systems still keep the keys in the state file, mode 0600, until a keystore is added for them.
- **Directory is first-come.** The hub can refuse service or register a handle first. A substituted key is caught at SAS comparison, not at lookup.
- **Metadata visible to the hub:** who talks to whom, when, message sizes and kinds. Template contents, fields and reply text are ciphertext.
- **Single device per person.** A new machine means a new key, and contacts must re-verify.
- **Templates are hard-coded** in `src/protocol.ts`.
- **Hibernation sockets.** The newest connection per handle wins; older ones are closed with code 4000.
- **Watcher wake-up** depends on a research-preview feature (channels), which needs the development flag and per-project approval. Tested on Claude Code 2.1.352: an idle session woke on an event and reported an order without acting on it. Not yet tested: an order arriving while the session is mid-turn.
- **Watcher approval is per folder.** The watcher folder's project entry is used only after Claude Code approves that folder and its servers. Until that happens, `claude mcp get` in that folder still shows the user entry. Check with a session started in the folder.
