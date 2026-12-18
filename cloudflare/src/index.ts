import { DurableObject } from 'cloudflare:workers';
import {
  authString,
  HANDLE_RE,
  type ClientMsg,
  type DirectoryEntry,
  type Envelope,
  type ServerMsg,
} from '../../src/protocol.js';

export interface Env {
  HANDLES: DurableObjectNamespace<Handle>;
  /** "eu" in deployed config (wrangler.jsonc). "local-unrestricted" only in wrangler.test.jsonc. Anything else fails closed. */
  JURISDICTION?: string;
}

type Identity = {
  handle: string;
  sign_pub: string;
  enc_pub: string;
};

interface Attachment {
  authed: boolean;
  handle?: string;
  nonce?: string;
}

/**
 * Every handle's object is pinned to the EU, so identity and outbox are stored there.
 * Local workerd does not implement jurisdiction restrictions, so the test config sets
 * "local-unrestricted". Any other value throws.
 */
function namespaceFor(env: Env) {
  if (env.JURISDICTION === 'eu') return env.HANDLES.jurisdiction('eu');
  if (env.JURISDICTION === 'local-unrestricted') return env.HANDLES;
  throw new Error('handles must be pinned to the EU jurisdiction');
}

function handleStub(env: Env, handle: string) {
  const ns = namespaceFor(env);
  return ns.get(ns.idFromName(handle));
}

/**
 * One object per handle. It holds the handle's public keys, a durable outbox, and the
 * handle's WebSockets. It never sees plaintext: it routes signed, encrypted envelopes.
 */
export class Handle extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS identity (
          k INTEGER PRIMARY KEY CHECK (k = 1),
          handle TEXT NOT NULL,
          sign_pub TEXT NOT NULL,
          enc_pub TEXT NOT NULL
        )`);
      ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS outbox (
          id TEXT PRIMARY KEY,
          envelope TEXT NOT NULL
        )`);
    });
  }

  private identity(): Identity | undefined {
    return this.ctx.storage.sql
      .exec<Identity>('SELECT handle, sign_pub, enc_pub FROM identity WHERE k = 1')
      .toArray()[0];
  }

  /** First registration wins. Later calls return "taken". */
  register(handle: string, signPub: string, encPub: string): 'ok' | 'taken' {
    if (this.identity()) return 'taken';
    this.ctx.storage.sql.exec(
      'INSERT INTO identity (k, handle, sign_pub, enc_pub) VALUES (1, ?, ?, ?)',
      handle,
      signPub,
      encPub,
    );
    return 'ok';
  }

  directory(): DirectoryEntry | null {
    const id = this.identity();
    return id ? { handle: id.handle, signPub: id.sign_pub, encPub: id.enc_pub } : null;
  }

  /** Called by another handle's object. Stores the envelope durably, then pushes it to live sockets. */
  async enqueue(envelope: Envelope): Promise<void> {
    if (!this.identity()) throw new Error('unknown recipient');
    this.ctx.storage.sql.exec(
      'INSERT OR IGNORE INTO outbox (id, envelope) VALUES (?, ?)',
      envelope.id,
      JSON.stringify(envelope),
    );
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as Attachment | null;
      if (att?.authed) this.send(ws, { type: 'deliver', envelope });
    }
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== '/ws' || request.headers.get('upgrade') !== 'websocket') {
      return new Response('not found', { status: 404 });
    }
    const id = this.identity();
    if (!id) return new Response('unknown handle', { status: 404 });

    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))));
    server.serializeAttachment({ authed: false, nonce } satisfies Attachment);
    this.send(server, { type: 'challenge', nonce });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const att = (ws.deserializeAttachment() as Attachment | null) ?? { authed: false };
    const id = this.identity();
    if (!id) return ws.close(4004, 'unknown handle');

    let msg: ClientMsg;
    try {
      msg = JSON.parse(String(message)) as ClientMsg;
    } catch {
      return this.send(ws, { type: 'error', message: 'bad json' });
    }

    if (!att.authed) {
      if (msg.type !== 'auth' || !att.nonce) return this.send(ws, { type: 'error', message: 'not authenticated' });
      // Single-use challenge: clear it before verifying, so a captured signature cannot be retried.
      const nonce = att.nonce;
      ws.serializeAttachment({ authed: false } satisfies Attachment);
      const ok = await verifyEd25519(id.sign_pub, authString(id.handle, nonce), msg.sig);
      if (!ok) return this.send(ws, { type: 'error', message: 'auth failed' });

      ws.serializeAttachment({ authed: true, handle: id.handle } satisfies Attachment);
      // One live socket per handle: the newest connection wins.
      for (const other of this.ctx.getWebSockets()) {
        if (other === ws) continue;
        const oatt = other.deserializeAttachment() as Attachment | null;
        if (oatt?.authed) other.close(4000, 'replaced');
      }
      this.send(ws, { type: 'ready' });
      for (const row of this.ctx.storage.sql.exec<{ envelope: string }>('SELECT envelope FROM outbox ORDER BY rowid').toArray()) {
        this.send(ws, { type: 'deliver', envelope: JSON.parse(row.envelope) as Envelope });
      }
      return;
    }

    switch (msg.type) {
      case 'send': {
        const envelope = msg.envelope;
        if (envelope.from !== att.handle) return this.send(ws, { type: 'error', message: 'sender mismatch' });
        if (!HANDLE_RE.test(envelope.to)) return this.send(ws, { type: 'error', message: 'invalid recipient' });
        try {
          await handleStub(this.env, envelope.to).enqueue(envelope);
        } catch (e) {
          this.send(ws, { type: 'error', message: e instanceof Error ? e.message : 'delivery failed' });
        }
        return;
      }
      case 'ack': {
        for (const messageId of msg.ids) {
          this.ctx.storage.sql.exec('DELETE FROM outbox WHERE id = ?', messageId);
        }
        return;
      }
      case 'auth':
        return;
    }
  }

  private send(ws: WebSocket, msg: ServerMsg): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // Socket already closed; the outbox keeps the message until the recipient acks it.
    }
  }
}

async function verifyEd25519(spkiB64: string, data: string, sigB64: string): Promise<boolean> {
  try {
    const key = await crypto.subtle.importKey(
      'spki',
      Uint8Array.from(atob(spkiB64), (c) => c.charCodeAt(0)),
      { name: 'Ed25519' },
      false,
      ['verify'],
    );
    return await crypto.subtle.verify(
      { name: 'Ed25519' },
      key,
      Uint8Array.from(atob(sigB64), (c) => c.charCodeAt(0)),
      new TextEncoder().encode(data),
    );
  } catch {
    return false;
  }
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    if (request.method === 'POST' && url.pathname === '/register') {
      const body = (await request.json()) as { handle?: string; signPub?: string; encPub?: string };
      if (!body.handle || !HANDLE_RE.test(body.handle) || !body.signPub || !body.encPub) {
        return json(400, { error: 'invalid registration' });
      }
      const result = await handleStub(env, body.handle).register(body.handle, body.signPub, body.encPub);
      return result === 'ok' ? json(201, { ok: true }) : json(409, { error: 'handle taken' });
    }

    const dir = url.pathname.match(/^\/directory\/([a-z0-9_-]+)$/);
    if (request.method === 'GET' && dir) {
      const record = await handleStub(env, dir[1]).directory();
      return record ? json(200, record) : json(404, { error: 'unknown handle' });
    }

    if (url.pathname === '/ws') {
      const handle = url.searchParams.get('handle') ?? '';
      if (!HANDLE_RE.test(handle)) return json(400, { error: 'invalid handle' });
      return handleStub(env, handle).fetch(request);
    }

    return json(404, { error: 'not found' });
  },
};
