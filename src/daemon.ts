import { EventEmitter } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { renameSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { WebSocket } from 'ws';
import { keychainAvailable, keychainGet, keychainSet } from './keystore.js';
import {
  canonical,
  contactKey,
  newIdentity,
  open,
  publicOf,
  sas,
  seal,
  signData,
  verifyData,
  type Identity,
  type PublicIdentity,
} from './crypto.js';
import {
  aadFields,
  authString,
  DirectoryEntry,
  FRESHNESS_MS,
  ORDER_TEMPLATES,
  PLAINTEXT_KINDS,
  REPLY_CHOICES,
  SEEN_IDS_LIMIT,
  type ClientMsg,
  type Envelope,
  type Kind,
  type ReplyChoice,
  type ServerMsg,
  type UnsignedEnvelope,
} from './protocol.js';

export type ContactStatus = 'outgoing-request' | 'incoming-request' | 'awaiting-sas' | 'active';

export interface Contact {
  status: ContactStatus;
  /** Keys pinned for this peer. Taken from the directory, then checked against the handshake. */
  peer: PublicIdentity;
  localConfirmed: boolean;
  remoteConfirmed: boolean;
}

export interface Reply {
  from: string;
  choice: ReplyChoice;
  text?: string;
  ts: number;
}

export interface SentOrder {
  orderId: string;
  to: string;
  template: string;
  fields: Record<string, string>;
  ts: number;
  replies: Reply[];
}

export interface InboxItem {
  n: number;
  ts: number;
  kind: 'contact' | 'order' | 'reply';
  from: string;
  orderId?: string;
  summary: string;
  data?: unknown;
  handled?: ReplyChoice;
}

export interface State {
  handle: string;
  hubUrl: string;
  localPort: number;
  localToken: string;
  identity: Identity;
  seqOut: Record<string, number>;
  seqIn: Record<string, number>;
  seenIds: string[];
  contacts: Record<string, Contact>;
  orders: Record<string, SentOrder>;
  inbox: InboxItem[];
}

export interface Rejection {
  id?: string;
  from?: string;
  kind?: Kind;
  reason: string;
  ts: number;
}

export class Daemon {
  readonly events = new EventEmitter();
  readonly rejections: Rejection[] = [];
  private ws?: WebSocket;
  private stopped = false;
  private localServer?: Server;

  constructor(
    private readonly statePath: string,
    readonly st: State,
  ) {}

  static create(opts: { statePath: string; handle: string; hubUrl: string; localPort: number }): Daemon {
    const identity = newIdentity();
    const st: State = {
      handle: opts.handle,
      hubUrl: opts.hubUrl,
      localPort: opts.localPort,
      localToken: randomBytes(24).toString('base64url'),
      identity,
      seqOut: {},
      seqIn: {},
      seenIds: [],
      contacts: {},
      orders: {},
      inbox: [],
    };
    const d = new Daemon(opts.statePath, st);
    if (keychainAvailable()) keychainSet(opts.statePath, JSON.stringify(identity));
    d.save();
    return d;
  }

  static load(statePath: string): Daemon {
    const st = JSON.parse(readFileSync(statePath, 'utf8')) as State;
    const d = new Daemon(statePath, st);
    if (!keychainAvailable()) return d;
    if ('signPriv' in st.identity) {
      // A state file from before the Keychain: store the keys first, then save the file without them.
      keychainSet(statePath, JSON.stringify(st.identity));
      d.save();
    } else {
      const stored = keychainGet(statePath);
      if (!stored) throw new Error(`no identity in the Keychain for ${statePath}`);
      st.identity = JSON.parse(stored) as Identity;
    }
    return d;
  }

  /**
   * Atomic write: temp file, then rename, mode 0600. With the Keychain, the file holds only the public
   * identity and the private keys stay in the Keychain.
   */
  save(): void {
    mkdirSync(dirname(this.statePath), { recursive: true });
    const onDisk = keychainAvailable() ? { ...this.st, identity: publicOf(this.st.identity) as Identity } : this.st;
    const tmp = `${this.statePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(onDisk, null, 2), { mode: 0o600 });
    renameSync(tmp, this.statePath);
  }

  // ---------------------------------------------------------------- hub connection

  connect(): void {
    this.stopped = false;
    const url = `${this.st.hubUrl.replace(/^http/, 'ws')}/ws?handle=${encodeURIComponent(this.st.handle)}`;
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.on('message', (raw) => void this.onHubMessage(JSON.parse(raw.toString()) as ServerMsg));
    ws.on('close', () => {
      this.authed = false;
      this.events.emit('disconnected');
      if (!this.stopped) setTimeout(() => this.connect(), 1000);
    });
    ws.on('error', () => {});
  }

  disconnect(): void {
    this.stopped = true;
    this.ws?.close();
  }

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN && this.authed;
  }

  private authed = false;

  private hubSend(msg: ClientMsg): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private async onHubMessage(msg: ServerMsg): Promise<void> {
    switch (msg.type) {
      case 'challenge':
        return this.hubSend({
          type: 'auth',
          sig: signData(this.st.identity.signPriv, authString(this.st.handle, msg.nonce)),
        });
      case 'ready':
        this.authed = true;
        this.events.emit('ready');
        return;
      case 'deliver': {
        await this.processInbound(msg.envelope);
        // Ack whether accepted or rejected: a rejected message must not sit in the hub queue forever.
        this.hubSend({ type: 'ack', ids: [msg.envelope.id] });
        return;
      }
      case 'error':
        this.events.emit('hub-error', msg.message);
        return;
    }
  }

  // ---------------------------------------------------------------- outbound

  private nextSeq(to: string): number {
    const n = (this.st.seqOut[to] ?? 0) + 1;
    this.st.seqOut[to] = n;
    return n;
  }

  private buildEnvelope(to: string, kind: Kind, payload: unknown): Envelope {
    const encrypted = !PLAINTEXT_KINDS.includes(kind);
    const base = {
      v: 1 as const,
      id: randomUUID(),
      from: this.st.handle,
      to,
      seq: this.nextSeq(to),
      ts: Date.now(),
      kind,
    };
    let nonce = '';
    let body: string;
    if (encrypted) {
      const contact = this.st.contacts[to];
      if (!contact) throw new Error(`no contact with ${to}`);
      const sealed = seal(
        contactKey(this.st.identity, contact.peer),
        canonical(aadFields(base)),
        JSON.stringify(payload),
      );
      nonce = sealed.nonce;
      body = sealed.body;
    } else {
      body = Buffer.from(JSON.stringify(payload)).toString('base64');
    }
    const unsigned: UnsignedEnvelope = { ...base, nonce, body };
    return { ...unsigned, sig: signData(this.st.identity.signPriv, canonical(unsigned)) };
  }

  private transmit(to: string, kind: Kind, payload: unknown): void {
    if (!this.connected) throw new Error('not connected to hub');
    const envelope = this.buildEnvelope(to, kind, payload);
    this.save(); // persist the new seq before it leaves, so it is never reused
    this.hubSend({ type: 'send', envelope });
    this.events.emit('sent', envelope);
  }

  // ---------------------------------------------------------------- contacts

  async requestContact(peer: string): Promise<void> {
    if (this.st.contacts[peer]) throw new Error(`contact with ${peer} already exists (${this.st.contacts[peer].status})`);
    const dir = await fetchDirectory(this.st.hubUrl, peer);
    this.st.contacts[peer] = {
      status: 'outgoing-request',
      peer: publicOf(dir),
      localConfirmed: false,
      remoteConfirmed: false,
    };
    this.save();
    this.transmit(peer, 'contact-request', publicOf(this.st.identity));
  }

  /** Withdraws our request before the peer accepts. The peer drops its incoming request too. */
  cancelRequest(peer: string): void {
    this.requireContact(peer, 'outgoing-request');
    // Send first: if the hub is unreachable, nothing changes and the request can be cancelled later.
    this.transmit(peer, 'contact-cancel', {});
    delete this.st.contacts[peer];
    this.save();
  }

  acceptContact(peer: string): void {
    const c = this.requireContact(peer, 'incoming-request');
    c.status = 'awaiting-sas';
    this.save();
    this.transmit(peer, 'contact-accept', publicOf(this.st.identity));
  }

  confirmContact(peer: string): void {
    const c = this.requireContact(peer, 'awaiting-sas');
    c.localConfirmed = true;
    if (c.remoteConfirmed) c.status = 'active';
    this.save();
    this.transmit(peer, 'contact-confirm', { sas: this.sasFor(peer) });
  }

  sasFor(peer: string): string {
    const c = this.st.contacts[peer];
    if (!c) throw new Error(`no contact with ${peer}`);
    return sas(publicOf(this.st.identity), c.peer);
  }

  private requireContact(peer: string, status: ContactStatus): Contact {
    const c = this.st.contacts[peer];
    if (!c) throw new Error(`no contact with ${peer}`);
    if (c.status !== status) throw new Error(`contact with ${peer} is ${c.status}, expected ${status}`);
    return c;
  }

  // ---------------------------------------------------------------- orders

  sendOrder(to: string, template: string, fields: Record<string, string>): string {
    this.requireContact(to, 'active');
    const def = ORDER_TEMPLATES[template];
    if (!def) throw new Error(`unknown template ${template}`);
    for (const f of def.fields) {
      if (f.required && !fields[f.name]) throw new Error(`missing required field ${f.name}`);
    }
    const orderId = randomUUID();
    this.st.orders[orderId] = { orderId, to, template, fields, ts: Date.now(), replies: [] };
    this.save();
    this.transmit(to, 'order', { orderId, template, version: def.version, fields });
    return orderId;
  }

  reply(orderId: string, choice: ReplyChoice, text?: string): void {
    if (!REPLY_CHOICES.includes(choice)) throw new Error(`unknown reply ${choice}`);
    if (choice === 'other' && !text) throw new Error('"other" needs text');
    const item = this.st.inbox.find((i) => i.kind === 'order' && i.orderId === orderId);
    if (!item) throw new Error(`no order ${orderId} in inbox`);
    this.requireContact(item.from, 'active');
    item.handled = choice;
    this.save();
    this.transmit(item.from, 'reply', { orderId, choice, text });
  }

  // ---------------------------------------------------------------- inbound

  private async processInbound(env: Envelope): Promise<void> {
    try {
      await this.acceptInbound(env);
    } catch (e) {
      this.reject(env, e instanceof Error ? e.message : String(e));
    }
  }

  private reject(env: Partial<Envelope>, reason: string): void {
    const r: Rejection = { id: env.id, from: env.from, kind: env.kind, reason, ts: Date.now() };
    this.rejections.push(r);
    this.events.emit('rejected', r);
  }

  private async acceptInbound(env: Envelope): Promise<void> {
    if (env.v !== 1) throw new Error('unsupported version');
    if (env.to !== this.st.handle) throw new Error('not addressed to this handle');
    if (this.st.seenIds.includes(env.id)) throw new Error('duplicate message id');
    if (Math.abs(Date.now() - env.ts) > FRESHNESS_MS) throw new Error('timestamp outside freshness window');

    // Replay defense: sequence numbers from each sender are strictly increasing and persisted.
    const last = this.st.seqIn[env.from] ?? 0;
    if (env.seq <= last) throw new Error(`replay: seq ${env.seq} not greater than last accepted ${last}`);

    // Sender identity: pinned contact key, or the directory for a first contact request.
    const contact = this.st.contacts[env.from];
    let senderDir: PublicIdentity | undefined = contact?.peer;
    if (!senderDir) {
      if (env.kind !== 'contact-request') throw new Error('message from non-contact');
      senderDir = publicOf(await fetchDirectory(this.st.hubUrl, env.from));
    }

    const unsigned: UnsignedEnvelope = {
      v: env.v,
      id: env.id,
      from: env.from,
      to: env.to,
      seq: env.seq,
      ts: env.ts,
      kind: env.kind,
      nonce: env.nonce,
      body: env.body,
    };
    if (!verifyData(senderDir.signPub, canonical(unsigned), env.sig)) throw new Error('bad signature');

    let payload: Record<string, unknown>;
    if (PLAINTEXT_KINDS.includes(env.kind)) {
      payload = JSON.parse(Buffer.from(env.body, 'base64').toString('utf8'));
    } else {
      if (!contact || contact.status === 'outgoing-request' || contact.status === 'incoming-request') {
        throw new Error('encrypted message without an established key');
      }
      const aad = canonical(aadFields(env));
      payload = JSON.parse(open(contactKey(this.st.identity, contact.peer), aad, env.nonce, env.body));
    }

    // Commit the sequence number and id before applying the message. Even a message we reject
    // on state grounds is then never accepted a second time.
    this.st.seqIn[env.from] = env.seq;
    this.st.seenIds.push(env.id);
    if (this.st.seenIds.length > SEEN_IDS_LIMIT) this.st.seenIds.splice(0, this.st.seenIds.length - SEEN_IDS_LIMIT);
    this.save();

    this.apply(env, payload, senderDir, contact);
  }

  private apply(
    env: Envelope,
    payload: Record<string, unknown>,
    senderDir: PublicIdentity,
    contact: Contact | undefined,
  ): void {
    const from = env.from;
    switch (env.kind) {
      case 'contact-request': {
        if (contact) throw new Error('contact already exists');
        const pk = payload as unknown as PublicIdentity;
        if (pk.signPub !== senderDir.signPub || pk.encPub !== senderDir.encPub) {
          throw new Error('handshake keys do not match directory');
        }
        this.st.contacts[from] = { status: 'incoming-request', peer: senderDir, localConfirmed: false, remoteConfirmed: false };
        this.addInbox({ kind: 'contact', from, summary: `Contact request from ${from}` });
        return;
      }
      case 'contact-cancel': {
        if (!contact || contact.status !== 'incoming-request') throw new Error('cancel without a pending incoming request');
        delete this.st.contacts[from];
        this.addInbox({ kind: 'contact', from, summary: `${from} cancelled the contact request` });
        return;
      }
      case 'contact-accept': {
        const c = this.requireSyncContact(from, 'outgoing-request');
        const pk = payload as unknown as PublicIdentity;
        if (pk.signPub !== c.peer.signPub || pk.encPub !== c.peer.encPub) {
          throw new Error('accept keys do not match pinned keys');
        }
        c.status = 'awaiting-sas';
        this.addInbox({
          kind: 'contact',
          from,
          summary: `${from} accepted. Compare SAS ${this.sasFor(from)} out-of-band, then confirm`,
        });
        return;
      }
      case 'contact-confirm': {
        const c = this.requireSyncContact(from, 'awaiting-sas');
        if (payload.sas !== this.sasFor(from)) throw new Error('SAS mismatch: possible key substitution');
        c.remoteConfirmed = true;
        if (c.localConfirmed) c.status = 'active';
        this.addInbox({ kind: 'contact', from, summary: `${from} confirmed the SAS` + (c.status === 'active' ? '. Contact active' : '') });
        return;
      }
      case 'order': {
        this.requireSyncContact(from, 'active');
        const template = payload.template as string;
        if (!ORDER_TEMPLATES[template]) throw new Error(`unknown template ${template}`);
        this.addInbox({
          kind: 'order',
          from,
          orderId: payload.orderId as string,
          summary: `Order from ${from}: ${ORDER_TEMPLATES[template].title}`,
          data: { template, fields: payload.fields },
        });
        return;
      }
      case 'reply': {
        this.requireSyncContact(from, 'active');
        const orderId = payload.orderId as string;
        const order = this.st.orders[orderId];
        if (!order || order.to !== from) throw new Error('reply for an order not sent to this peer');
        const choice = payload.choice as ReplyChoice;
        const text = payload.text as string | undefined;
        order.replies.push({ from, choice, text, ts: Date.now() });
        this.addInbox({ kind: 'reply', from, orderId, summary: `${from} replied "${choice}"${text ? `: ${text}` : ''}` });
        return;
      }
    }
  }

  private requireSyncContact(peer: string, status: ContactStatus): Contact {
    const c = this.st.contacts[peer];
    if (!c) throw new Error('message from non-contact');
    if (c.status !== status) throw new Error(`contact is ${c.status}, expected ${status}`);
    return c;
  }

  addInbox(item: Omit<InboxItem, 'n' | 'ts'>): void {
    const full: InboxItem = { n: this.st.inbox.length + 1, ts: Date.now(), ...item };
    this.st.inbox.push(full);
    this.save();
    this.events.emit('inbox', full);
  }

  // ---------------------------------------------------------------- local API

  startLocalApi(): Promise<number> {
    this.localServer = createServer((req, res) => void this.handleLocal(req, res));
    return new Promise((resolve) => {
      this.localServer!.listen(this.st.localPort, '127.0.0.1', () => {
        this.st.localPort = (this.localServer!.address() as AddressInfo).port;
        this.save();
        resolve(this.st.localPort);
      });
    });
  }

  stopLocalApi(): Promise<void> {
    return new Promise((resolve) => {
      if (!this.localServer) return resolve();
      this.localServer.close(() => resolve());
      // An open long poll would otherwise hold the close until it times out.
      this.localServer.closeAllConnections();
    });
  }

  private async handleLocal(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers['x-tunnel-token'] !== this.st.localToken) return sendJson(res, 401, { error: 'unauthorized' });
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const body = req.method === 'POST' ? JSON.parse((await readAll(req)) || '{}') : {};
      const route = `${req.method} ${url.pathname}`;

      if (route === 'GET /status') {
        return sendJson(res, 200, {
          handle: this.st.handle,
          hubConnected: this.connected,
          contacts: Object.fromEntries(Object.entries(this.st.contacts).map(([p, c]) => [p, c.status])),
        });
      }
      if (route === 'GET /contacts') {
        return sendJson(
          res,
          200,
          Object.entries(this.st.contacts).map(([peer, c]) => ({
            peer,
            status: c.status,
            sas: c.status === 'awaiting-sas' || c.status === 'active' ? this.sasFor(peer) : undefined,
          })),
        );
      }
      if (route === 'POST /contacts') {
        await this.requestContact(body.peer);
        return sendJson(res, 200, { ok: true });
      }
      const del = url.pathname.match(/^\/contacts\/([a-z0-9_-]+)$/);
      if (req.method === 'DELETE' && del) {
        this.cancelRequest(del[1]);
        return sendJson(res, 200, { ok: true });
      }
      const m = url.pathname.match(/^\/contacts\/([a-z0-9_-]+)\/(accept|confirm)$/);
      if (req.method === 'POST' && m) {
        if (m[2] === 'accept') this.acceptContact(m[1]);
        else this.confirmContact(m[1]);
        return sendJson(res, 200, { ok: true });
      }
      if (route === 'GET /templates') return sendJson(res, 200, ORDER_TEMPLATES);
      if (route === 'POST /orders') {
        const orderId = this.sendOrder(body.to, body.template, body.fields ?? {});
        return sendJson(res, 200, { orderId });
      }
      if (route === 'GET /orders') return sendJson(res, 200, Object.values(this.st.orders));
      if (route === 'POST /replies') {
        this.reply(body.orderId, body.choice, body.text);
        return sendJson(res, 200, { ok: true });
      }
      if (route === 'GET /inbox') {
        const after = Number(url.searchParams.get('after') ?? 0);
        return sendJson(res, 200, this.st.inbox.filter((i) => i.n > after));
      }
      if (route === 'GET /wait') {
        const after = Number(url.searchParams.get('after') ?? 0);
        const timeout = Math.min(Number(url.searchParams.get('timeout') ?? 25), 55) * 1000;
        const items = await this.waitForInbox(after, timeout);
        return sendJson(res, 200, items);
      }
      sendJson(res, 404, { error: 'not found' });
    } catch (e) {
      sendJson(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
  }

  private waitForInbox(after: number, timeoutMs: number): Promise<InboxItem[]> {
    const current = () => this.st.inbox.filter((i) => i.n > after);
    const ready = current();
    if (ready.length > 0) return Promise.resolve(ready);
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.events.off('inbox', done);
        resolve(current());
      };
      const timer = setTimeout(done, timeoutMs);
      this.events.on('inbox', done);
    });
  }
}

export async function fetchDirectory(hubUrl: string, handle: string): Promise<DirectoryEntry> {
  const res = await fetch(`${hubUrl}/directory/${handle}`);
  if (!res.ok) throw new Error(`no such handle: ${handle}`);
  return (await res.json()) as DirectoryEntry;
}

export async function registerIdentity(hubUrl: string, handle: string, id: PublicIdentity): Promise<void> {
  const res = await fetch(`${hubUrl}/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ handle, ...id }),
  });
  if (!res.ok) throw new Error(`register failed: ${res.status} ${await res.text()}`);
}

function readAll(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => (data += chunk));
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}
