process.env.CLAUDETUNNEL_KEYSTORE = 'file'; // tests keep identities in the state file, not the Keychain
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { WebSocket } from 'ws';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { Daemon, registerIdentity, type InboxItem } from '../src/daemon.js';
import { createMcpServer, watchInbox } from '../src/mcp.js';
import { publicOf, sas, signData } from '../src/crypto.js';
import { authString, type Envelope, type ServerMsg } from '../src/protocol.js';

const PORT = 8799;
const hubUrl = `http://127.0.0.1:${PORT}`;
const wsUrl = `ws://127.0.0.1:${PORT}`;
const projectRoot = new URL('..', import.meta.url).pathname;

const waitFor = async (pred: () => boolean, label: string, ms = 5000): Promise<void> => {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error(`timed out waiting for: ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Start `wrangler dev` with the test config (unrestricted namespace, inject route) and fresh storage. */
async function startWorker(persistDir: string): Promise<ChildProcess> {
  const child = spawn(
    'npx',
    ['wrangler', 'dev', '--config', 'wrangler.test.jsonc', '--ip', '127.0.0.1', '--port', String(PORT), '--persist-to', persistDir],
    { cwd: projectRoot, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let log = '';
  child.stdout?.on('data', (d) => (log += d));
  child.stderr?.on('data', (d) => (log += d));
  const start = Date.now();
  for (;;) {
    try {
      const res = await fetch(`${hubUrl}/directory/nobody`);
      if (res.status === 404) return child;
    } catch {
      // not up yet
    }
    if (Date.now() - start > 90_000) {
      child.kill();
      throw new Error(`wrangler dev did not start:\n${log}`);
    }
    await sleep(250);
  }
}

/** Test-only: put an envelope into a recipient's outbox as if a malicious hub had done it. */
const inject = (envelope: Envelope) =>
  fetch(`${hubUrl}/__test/enqueue`, { method: 'POST', body: JSON.stringify(envelope) });

describe('claudetunnel PoC on Cloudflare', () => {
  let home: string;
  let worker: ChildProcess;
  let alice: Daemon;
  let bob: Daemon;
  const sentByAlice: Envelope[] = [];
  let orderId: string;
  let orderEnvelope: Envelope;

  before(async () => {
    home = mkdtempSync(join(tmpdir(), 'claudetunnel-test-'));
    worker = await startWorker(join(home, 'do-state'));

    alice = Daemon.create({ statePath: join(home, 'alice.json'), handle: 'alice', hubUrl, localPort: 0 });
    bob = Daemon.create({ statePath: join(home, 'bob.json'), handle: 'bob', hubUrl, localPort: 0 });
    await registerIdentity(hubUrl, 'alice', publicOf(alice.st.identity));
    await registerIdentity(hubUrl, 'bob', publicOf(bob.st.identity));

    alice.events.on('sent', (e: Envelope) => sentByAlice.push(e));
    alice.connect();
    bob.connect();
    await waitFor(() => alice.connected && bob.connected, 'both daemons authenticated');
  });

  after(async () => {
    alice?.disconnect();
    bob?.disconnect();
    worker?.kill();
    rmSync(home, { recursive: true, force: true });
  });

  it('rejects a second registration for the same handle', async () => {
    const res = await fetch(`${hubUrl}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ handle: 'alice', ...publicOf(bob.st.identity) }),
    });
    assert.equal(res.status, 409);
  });

  it('establishes a contact only after both sides confirm the same SAS', async () => {
    await alice.requestContact('bob');
    await waitFor(() => bob.st.contacts.alice?.status === 'incoming-request', 'bob sees request');

    bob.acceptContact('alice');
    await waitFor(() => alice.st.contacts.bob?.status === 'awaiting-sas', 'alice sees accept');

    assert.equal(alice.sasFor('bob'), bob.sasFor('alice'), 'both sides derive the same SAS');

    alice.confirmContact('bob');
    await waitFor(() => alice.st.contacts.bob?.status === 'awaiting-sas', 'alice waits for bob');
    bob.confirmContact('alice');
    await waitFor(
      () => alice.st.contacts.bob?.status === 'active' && bob.st.contacts.alice?.status === 'active',
      'both active',
    );
  });

  it('a request cancelled before accept is removed on both sides', async () => {
    const carol = Daemon.create({ statePath: join(home, 'carol.json'), handle: 'carol', hubUrl, localPort: 0 });
    await registerIdentity(hubUrl, 'carol', publicOf(carol.st.identity));
    carol.connect();
    try {
      await waitFor(() => carol.connected, 'carol authenticated');
      await alice.requestContact('carol');
      await waitFor(() => carol.st.contacts.alice?.status === 'incoming-request', 'carol sees request');

      alice.cancelRequest('carol');
      await waitFor(() => carol.st.contacts.alice === undefined, 'carol drops the request');
      assert.equal(alice.st.contacts.carol, undefined, 'alice drops her request');
      assert.ok(carol.st.inbox.some((i) => i.summary === 'alice cancelled the contact request'));
    } finally {
      carol.disconnect();
    }
  });

  it('delivers an encrypted order to the inbox and routes a reply back', async () => {
    orderId = await alice.sendOrder('bob', 'verify-frontend', {
      repo: 'sporing-ios',
      branch: 'feature/tracking-cards',
      steps: 'open a parcel with two events',
      expected: 'events are ordered newest first',
    });
    await waitFor(() => bob.st.inbox.some((i: InboxItem) => i.kind === 'order'), 'bob inbox has order');

    const received = bob.st.inbox.find((i) => i.kind === 'order')!;
    assert.equal(received.from, 'alice');
    assert.equal(received.orderId, orderId);

    // The hub only holds ciphertext for the order body.
    orderEnvelope = sentByAlice.find((e) => e.kind === 'order')!;
    assert.ok(!JSON.stringify(orderEnvelope).includes('sporing-ios'));

    bob.reply(orderId, 'hold', 'later this week');
    await waitFor(() => alice.st.orders[orderId]?.replies.length === 1, 'alice gets reply');
    assert.equal(alice.st.orders[orderId].replies[0].choice, 'hold');
    assert.equal(alice.st.orders[orderId].replies[0].text, 'later this week');
  });

  it('rejects a replayed message (same envelope, delivered again)', async () => {
    const inboxBefore = bob.st.inbox.length;
    const rejectionsBefore = bob.rejections.length;
    const res = await inject(orderEnvelope);
    assert.equal(res.status, 204);
    await waitFor(() => bob.rejections.length > rejectionsBefore, 'replay rejected');
    assert.match(bob.rejections.at(-1)!.reason, /replay|duplicate/);
    assert.equal(bob.st.inbox.length, inboxBefore);
  });

  it('still rejects the replay after the receiver restarts (state is persisted)', async () => {
    bob.disconnect();
    await sleep(100);
    const bobRestarted = Daemon.load(join(home, 'bob.json'));
    bobRestarted.connect();
    await waitFor(() => bobRestarted.connected, 'restarted bob authenticated');

    const inboxBefore = bobRestarted.st.inbox.length;
    await inject(orderEnvelope);
    await waitFor(() => bobRestarted.rejections.length > 0, 'replay after restart rejected');
    assert.match(bobRestarted.rejections.at(-1)!.reason, /replay|duplicate/);
    assert.equal(bobRestarted.st.inbox.length, inboxBefore);

    bobRestarted.disconnect();
    await sleep(100);
    bob = Daemon.load(join(home, 'bob.json'));
    bob.connect();
    await waitFor(() => bob.connected, 'bob reconnected');
  });

  it('rejects a tampered envelope (new id, old signature)', async () => {
    const rejectionsBefore = bob.rejections.length;
    const tampered: Envelope = { ...orderEnvelope, id: 'forged-id', seq: orderEnvelope.seq + 100 };
    await inject(tampered);
    await waitFor(() => bob.rejections.length > rejectionsBefore, 'tampered rejected');
    assert.equal(bob.rejections.at(-1)!.reason, 'bad signature');
  });

  it('rejects an auth signature that was captured for an earlier challenge', async () => {
    const connect = (): Promise<{ nonce: string; ws: WebSocket }> =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`${wsUrl}/ws?handle=alice`);
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString()) as ServerMsg;
          if (msg.type === 'challenge') resolve({ nonce: msg.nonce, ws });
        });
        ws.on('error', reject);
      });

    const first = await connect();
    const capturedSig = signData(alice.st.identity.signPriv, authString('alice', first.nonce));
    first.ws.close();

    const second = await connect();
    const result = await new Promise<ServerMsg>((resolve) => {
      second.ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as ServerMsg;
        if (msg.type !== 'challenge') resolve(msg);
      });
      second.ws.send(JSON.stringify({ type: 'auth', sig: capturedSig }));
    });
    second.ws.close();

    assert.deepEqual(result, { type: 'error', message: 'auth failed' });
  });

  it('changes the SAS if a key is substituted', () => {
    const genuine = sas(publicOf(alice.st.identity), publicOf(bob.st.identity));
    const substituted = sas(publicOf(alice.st.identity), { ...publicOf(bob.st.identity), encPub: publicOf(alice.st.identity).encPub });
    assert.equal(genuine, alice.sasFor('bob'));
    assert.notEqual(genuine, substituted);
  });

  it('serves the local API only with the session token', async () => {
    const port = await alice.startLocalApi();
    try {
      const denied = await fetch(`http://127.0.0.1:${port}/status`);
      assert.equal(denied.status, 401);
      const ok = await fetch(`http://127.0.0.1:${port}/status`, {
        headers: { 'x-tunnel-token': alice.st.localToken },
      });
      assert.equal(ok.status, 200);
      const body = (await ok.json()) as { contacts: Record<string, string> };
      assert.equal(body.contacts.bob, 'active');
    } finally {
      await alice.stopLocalApi();
    }
  });

  it('a watcher session on bob is notified of an order from the hub, without its text', async () => {
    await bob.startLocalApi();
    const statePath = join(home, 'bob.json');
    const server = await createMcpServer(statePath, { watch: true });
    const notices: { content: string; meta: Record<string, string> }[] = [];
    const [c, s] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'bob-watcher', version: '0' });
    client.fallbackNotificationHandler = async (n) => {
      if (n.method === 'notifications/claude/channel') notices.push(n.params as never);
    };
    await Promise.all([server.connect(s), client.connect(c)]);
    const ctrl = new AbortController();
    void watchInbox(server, statePath, ctrl.signal);
    try {
      await sleep(300); // let the watcher take its starting cursor before the order is sent
      await alice.sendOrder('bob', 'verify-frontend', { repo: 'secret-repo', branch: 'b', steps: 's', expected: 'e' });
      await waitFor(() => notices.length >= 1, 'watcher notified', 10000);
      assert.equal(notices[0].meta.kind, 'order');
      assert.equal(notices[0].meta.from, 'alice');
      assert.ok(!notices[0].content.includes('secret-repo'), 'the notice carries no order fields');
    } finally {
      ctrl.abort();
      await client.close();
      await bob.stopLocalApi();
    }
  });
});
