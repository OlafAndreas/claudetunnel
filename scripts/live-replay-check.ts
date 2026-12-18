/**
 * Replay checks against a live hub, using only public endpoints.
 *
 * Needs two initialised handles with an active contact (see README). The hub is not asked to
 * inject anything. Instead, the sender's own signing key re-sends an old envelope, and the
 * receiver's daemon must reject it.
 *
 *   HUB=https://... SENDER=alice RECEIVER=bob CLAUDETUNNEL_HOME=... npx tsx scripts/live-replay-check.ts
 */
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { Daemon } from '../src/daemon.js';
import { signData } from '../src/crypto.js';
import { authString, type Envelope, type ServerMsg } from '../src/protocol.js';

const hub = process.env.HUB ?? '';
const senderName = process.env.SENDER ?? '';
const receiverName = process.env.RECEIVER ?? '';
const home = process.env.CLAUDETUNNEL_HOME ?? '';
if (!hub || !senderName || !receiverName || !home) throw new Error('set HUB, SENDER, RECEIVER, CLAUDETUNNEL_HOME');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred: () => boolean, label: string, ms = 10_000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error(`timed out: ${label}`);
    await sleep(100);
  }
}

const results: { check: string; pass: boolean; detail: string }[] = [];
const record = (check: string, pass: boolean, detail: string) => {
  results.push({ check, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${check}  (${detail})`);
};

/** Raw socket authenticated as `handle`, for sending envelopes the daemon would never produce. */
function rawSocket(handle: string, signPriv: string): Promise<{ ws: WebSocket; send: (m: object) => void; next: () => Promise<ServerMsg> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${hub.replace(/^http/, 'ws')}/ws?handle=${handle}`);
    const queue: ServerMsg[] = [];
    const waiters: ((m: ServerMsg) => void)[] = [];
    let authed = false;
    const next = () => new Promise<ServerMsg>((res) => (queue.length ? res(queue.shift()!) : waiters.push(res)));
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString()) as ServerMsg;
      if (!authed && m.type === 'challenge') {
        authed = true;
        ws.send(JSON.stringify({ type: 'auth', sig: signData(signPriv, authString(handle, m.nonce)) }));
        return;
      }
      const w = waiters.shift();
      if (w) w(m);
      else queue.push(m);
    });
    ws.on('error', reject);
    next().then(async (ready) => {
      if (ready.type !== 'ready') return reject(new Error(`auth failed: ${JSON.stringify(ready)}`));
      resolve({ ws, send: (m) => ws.send(JSON.stringify(m)), next });
    });
  });
}

async function main(): Promise<void> {
  const sender = Daemon.load(join(home, `${senderName}.json`));
  let receiver = Daemon.load(join(home, `${receiverName}.json`));
  const sent: Envelope[] = [];
  sender.events.on('sent', (e: Envelope) => sent.push(e));

  sender.connect();
  receiver.connect();
  await waitFor(() => sender.connected && receiver.connected, 'both daemons connected');

  // 1. Produce a real order and capture its envelope.
  const orderId = sender.sendOrder(receiverName, 'verify-frontend', {
    repo: 'replay-check',
    branch: 'main',
    steps: 'replay check',
    expected: 'n/a',
  });
  await waitFor(() => receiver.st.inbox.some((i) => i.orderId === orderId), 'order delivered');
  const captured = sent.find((e) => e.kind === 'order')!;
  const inboxAfterOrder = receiver.st.inbox.length;
  sender.disconnect(); // the raw socket below replaces the sender's live connection anyway
  await sleep(300);

  const senderPriv = sender.st.identity.signPriv;
  const raw = await rawSocket(senderName, senderPriv);

  // 2. Replay the exact captured envelope through the live hub.
  const rejectionsBefore = receiver.rejections.length;
  raw.send({ type: 'send', envelope: captured });
  await waitFor(() => receiver.rejections.length > rejectionsBefore, 'replay rejection');
  const replayReason = receiver.rejections.at(-1)!.reason;
  record(
    'exact replay through live hub is rejected',
    /replay|duplicate/.test(replayReason) && receiver.st.inbox.length === inboxAfterOrder,
    replayReason,
  );

  // 2b. Fresh id but an old sequence number. Only the sequence check can catch this, since the
  // id is new. The signature is also wrong, but sequence is checked first.
  const rejBeforeSeq = receiver.rejections.length;
  raw.send({ type: 'send', envelope: { ...captured, id: crypto.randomUUID(), ts: Date.now() } });
  await waitFor(() => receiver.rejections.length > rejBeforeSeq, 'sequence rejection');
  const seqReason = receiver.rejections.at(-1)!.reason;
  record('old sequence number with a fresh id is rejected', /^replay: seq/.test(seqReason), seqReason);

  // 3. Tampered copy: new id, signature from the original message, seq jumped ahead.
  const rejBeforeTamper = receiver.rejections.length;
  const tampered: Envelope = { ...captured, id: crypto.randomUUID(), seq: captured.seq + 1000, ts: Date.now() };
  raw.send({ type: 'send', envelope: tampered });
  await waitFor(() => receiver.rejections.length > rejBeforeTamper, 'tamper rejection');
  const tamperReason = receiver.rejections.at(-1)!.reason;
  record('tampered envelope is rejected', tamperReason === 'bad signature', tamperReason);

  // 4. Auth replay: sign an old challenge's nonce, then present it on a new connection.
  raw.ws.close();
  const first = await new Promise<string>((resolve, reject) => {
    const ws = new WebSocket(`${hub.replace(/^http/, 'ws')}/ws?handle=${senderName}`);
    ws.once('message', (raw) => {
      const m = JSON.parse(raw.toString()) as ServerMsg;
      if (m.type !== 'challenge') return reject(new Error('expected challenge'));
      ws.close();
      resolve(m.nonce);
    });
    ws.on('error', reject);
  });
  const capturedSig = signData(senderPriv, authString(senderName, first));
  const replayed = await new Promise<ServerMsg>((resolve, reject) => {
    const ws = new WebSocket(`${hub.replace(/^http/, 'ws')}/ws?handle=${senderName}`);
    let seen = 0;
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString()) as ServerMsg;
      if (m.type === 'challenge' && seen++ === 0) ws.send(JSON.stringify({ type: 'auth', sig: capturedSig }));
      else if (m.type !== 'challenge') resolve(m);
    });
    ws.on('error', reject);
  });
  record('auth signature from an old challenge is rejected', replayed.type === 'error' && replayed.message === 'auth failed', JSON.stringify(replayed));

  // 5. Restart the receiver from disk and replay again: the persisted sequence must still reject it.
  receiver.disconnect();
  await sleep(300);
  receiver = Daemon.load(join(home, `${receiverName}.json`));
  receiver.connect();
  await waitFor(() => receiver.connected, 'receiver reconnected');
  const rawAfter = await rawSocket(senderName, senderPriv);
  const beforeRestartReplay = receiver.rejections.length;
  rawAfter.send({ type: 'send', envelope: { ...captured, id: crypto.randomUUID(), ts: Date.now() } });
  await waitFor(() => receiver.rejections.length > beforeRestartReplay, 'sequence replay after restart');
  const restartReason = receiver.rejections.at(-1)!.reason;
  record(
    'old sequence after receiver restart is rejected (persisted seq)',
    /^replay: seq/.test(restartReason) && receiver.st.inbox.length === inboxAfterOrder,
    restartReason,
  );

  rawAfter.ws.close();
  receiver.disconnect();
  console.log(`\n${results.filter((r) => r.pass).length}/${results.length} passed`);
  process.exitCode = results.every((r) => r.pass) ? 0 : 1;
  setTimeout(() => process.exit(), 200);
}

main().catch((e: Error) => {
  console.error('ERROR', e.message);
  process.exit(1);
});
