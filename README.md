# ClaudeTunnel (PoC)

Hand an "order" from your Claude session to a colleague's, end-to-end encrypted, and get an answer back. Humans decide what to do with incoming orders. Nothing runs automatically.

## Layout

| File | Role |
| --- | --- |
| `cloudflare/src/index.ts` | Hub: Worker + one Durable Object per handle (EU jurisdiction). Stores public keys, outbox (SQLite), hibernatable WebSockets. Holds no keys that can read messages. |
| `wrangler.jsonc` | Worker config. `JURISDICTION: "eu"` pins every handle's object to the EU. |
| `src/daemon.ts` | One per person and machine. Keys, contacts, inbox, replay checks, local API on 127.0.0.1. |
| `src/mcp.ts` | MCP server (v1 SDK) started by each Claude session. Proxies tools to the daemon. With `--watch`, pushes a channel notification per new inbox item. |
| `src/crypto.ts` | Ed25519 signatures, X25519 + HKDF contact key, ChaCha20-Poly1305, SAS. Node built-ins only. |
| `src/protocol.ts` | Envelope format, templates, reply choices. |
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

Claude session MCP config (per person, points at their own handle):

```json
{ "mcpServers": { "claudetunnel": { "command": "npx", "args": ["tsx", "/path/to/ClaudeTunnel/src/cli.ts", "mcp", "alice"] } } }
```

**Watcher session.** Exactly one session per person should run with `--watch`. It gets a channel notification for each new inbox item and wakes up when one arrives. Start it with the channel flag (research preview):

```sh
CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS=1 claude --dangerously-load-development-channels server:claudetunnel
```

The watcher's `.mcp.json` entry has `"args": [..., "mcp", "alice", "--watch"]`. Claude Code asks for approval of the server, and for the development channel, the first time.

Notifications carry only the kind, the sender's handle, and the inbox number. The model reads the item with `list_inbox` and does not act on it.

## Protocol

**Contacts.** `request_contact` → peer `accept_contact` → both see the same SAS (e.g. `901 412`) → both compare it out-of-band → both `confirm_contact`. Nothing flows before the contact is active.

**Orders.** `send_order` with a template id and fields. The receiver sees it in `list_inbox`. Nothing acts on it automatically. The human replies with `reply` (`accept`, `hold`, `decline`, `needs-info`, `done`, `other` + text).

**Encryption.** Each contact pair derives a ChaCha20-Poly1305 key from X25519 plus HKDF. Associated data binds the envelope header (id, from, to, seq, ts, kind), so a ciphertext cannot be moved to another message.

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
- **Norway (EEA) membership of the `eu` jurisdiction is unverified.** The Cloudflare page lists only "eu" and does not say which countries it covers.
- **Not yet deployed.** Nothing has been published to a Cloudflare account.
- **Strict ordering.** A message that arrives after a later one from the same sender is rejected as a replay. Gaps are not yet shown to the human. The hub is FIFO in the PoC.
- **Private keys in plaintext** in the state file (mode 0600). Needs OS keychain or similar before real use.
- **Directory is first-come.** The hub can refuse service or register a handle first. A substituted key is caught at SAS comparison, not at lookup.
- **Metadata visible to the hub:** who talks to whom, when, message sizes and kinds. Template contents, fields and reply text are ciphertext.
- **Single device per person.** A new machine means a new key, and contacts must re-verify.
- **Templates are hard-coded** in `src/protocol.ts`.
- **Hibernation sockets.** The newest connection per handle wins; older ones are closed with code 4000.
- **Watcher wake-up** depends on a research-preview feature (channels), which needs the development flag and per-project approval. Tested on Claude Code 2.1.352: an idle session woke on an event and reported an order without acting on it. Not yet tested: an order arriving while the session is mid-turn.
