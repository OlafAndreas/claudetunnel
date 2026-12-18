#!/usr/bin/env node
import { homedir } from 'node:os';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { Daemon, registerIdentity } from './daemon.js';
import { publicOf } from './crypto.js';
import { HANDLE_RE } from './protocol.js';
import { serveMcp } from './mcp.js';
import { serveSkills } from './skills.js';

const home = process.env.CLAUDETUNNEL_HOME ?? join(homedir(), '.claudetunnel');
const statePathFor = (handle: string) => join(home, `${handle}.json`);

function arg(name: string, fallback?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : fallback;
}

const [cmd, target] = process.argv.slice(2);

async function main(): Promise<void> {
  switch (cmd) {
    case 'init': {
      const handle = target;
      if (!handle || !HANDLE_RE.test(handle)) throw new Error('usage: init <handle> --hub <url> --port <localPort>');
      const statePath = statePathFor(handle);
      if (existsSync(statePath)) throw new Error(`${handle} already initialised at ${statePath}`);
      const hubUrl = arg('hub', 'http://127.0.0.1:8787')!;
      const localPort = Number(arg('port', '8790'));
      const d = Daemon.create({ statePath, handle, hubUrl, localPort });
      await registerIdentity(hubUrl, handle, publicOf(d.st.identity));
      console.error(`initialised ${handle}; state at ${statePath}`);
      return;
    }

    case 'daemon': {
      const d = Daemon.load(statePathFor(target!));
      d.events.on('rejected', (r) => console.error(`[rejected] ${r.kind ?? '?'} from ${r.from ?? '?'}: ${r.reason}`));
      d.events.on('inbox', (i) => console.error(`[inbox ${i.n}] ${i.summary}`));
      d.connect();
      await d.startLocalApi();
      console.error(`daemon for ${d.st.handle}: hub ${d.st.hubUrl}, local API 127.0.0.1:${d.st.localPort}`);
      return;
    }

    case 'mcp': {
      await serveMcp(statePathFor(target!), { watch: process.argv.includes('--watch') });
      return;
    }

    case 'skills': {
      await serveSkills();
      return;
    }

    default:
      console.error('commands: init <handle> --hub <url> --port <n> | daemon <handle> | mcp <handle> [--watch] | skills');
      process.exitCode = 1;
  }
}

main().catch((e: Error) => {
  console.error(e.message);
  process.exitCode = 1;
});
