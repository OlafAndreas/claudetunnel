import worker, { type Env, Handle } from './index.js';
import type { Envelope } from '../../src/protocol.js';

export { Handle };

/**
 * Used only by wrangler.test.jsonc. Adds a route that puts an envelope into a recipient's
 * outbox, as a malicious hub would. It is not part of the deployed Worker.
 */
export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'POST' && url.pathname === '/__test/enqueue') {
      const envelope = (await request.json()) as Envelope;
      const ns = env.HANDLES;
      await ns.get(ns.idFromName(envelope.to)).enqueue(envelope);
      return new Response(null, { status: 204 });
    }
    return worker.fetch(request, env);
  },
};
