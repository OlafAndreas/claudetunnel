process.env.CLAUDETUNNEL_KEYSTORE = 'file'; // tests keep identities in the state file, not the Keychain
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { Daemon } from '../src/daemon.js';
import { createMcpServer } from '../src/mcp.js';

type Result = { isError?: boolean; content: { type: string; text: string }[] };

describe('MCP server (v2 SDK) over the daemon local API', () => {
  let home: string;
  let daemon: Daemon;
  let client: Client;

  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Result> =>
    (await client.callTool({ name, arguments: args })) as Result;

  const json = (r: Result) => JSON.parse(r.content[0].text);

  before(async () => {
    home = mkdtempSync(join(tmpdir(), 'claudetunnel-mcp-'));
    const statePath = join(home, 'alice.json');
    // No hub: the daemon never connects. The local API still works, and that's all these tools use.
    daemon = Daemon.create({ statePath, handle: 'alice', hubUrl: 'http://127.0.0.1:1', localPort: 0 });
    await daemon.startLocalApi();

    const server = await createMcpServer(statePath);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'test', version: '0.0.1' });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  });

  after(async () => {
    await client?.close();
    await daemon?.stopLocalApi();
    rmSync(home, { recursive: true, force: true });
  });

  it('exposes the expected 12 tools', async () => {
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((t) => t.name).sort(),
      [
        'accept_contact',
        'cancel_request',
        'confirm_contact',
        'list_contacts',
        'list_inbox',
        'list_orders',
        'list_templates',
        'reply',
        'request_contact',
        'send_order',
        'status',
        'wait_for_replies',
      ].sort(),
    );
  });

  it('status reports the handle and that the hub is not connected', async () => {
    const r = await call('status');
    assert.equal(r.isError, undefined);
    assert.deepEqual(json(r), { handle: 'alice', hubConnected: false, contacts: {} });
  });

  it('lists the order templates', async () => {
    const r = await call('list_templates');
    assert.ok(json(r)['verify-frontend']);
  });

  it('returns an empty inbox, and wait_for_replies times out with nothing', async () => {
    assert.deepEqual(json(await call('list_inbox', { after: 0 })), []);
    assert.deepEqual(json(await call('wait_for_replies', { after: 0, timeout_seconds: 1 })), []);
  });

  it('send_order to someone who is not a contact is an error result, not a crash', async () => {
    const r = await call('send_order', {
      to: 'bob',
      template: 'verify-frontend',
      fields: { repo: 'x', branch: 'y', steps: 'z', expected: 'w' },
    });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /no contact with bob/);
  });

  it('reply to an unknown order is an error result', async () => {
    const r = await call('reply', { orderId: 'does-not-exist', choice: 'hold' });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /no order does-not-exist/);
  });

  it('rejects an invalid reply choice at the schema level', async () => {
    const r = await call('reply', { orderId: 'x', choice: 'maybe' });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /choice/);
  });

  it('request_contact with the hub unreachable is an error result', async () => {
    const r = await call('request_contact', { peer: 'bob' });
    assert.equal(r.isError, true);
  });

  it('does not let a path segment escape the local API route', async () => {
    const r = await call('confirm_contact', { peer: '../status' });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /not found/);
  });
});
