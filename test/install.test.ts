import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const PLUGIN = resolve(import.meta.dirname, '..', 'plugin', 'claudetunnel');
const INSTALL = join(PLUGIN, 'scripts', 'install.sh');
const UNINSTALL = join(PLUGIN, 'scripts', 'uninstall.sh');

describe('plugin installer (dry run, no changes made)', () => {
  let home: string;

  before(() => {
    home = mkdtempSync(join(tmpdir(), 'claudetunnel-install-'));
  });
  after(() => rmSync(home, { recursive: true, force: true }));

  const dryRun = (...extra: string[]) =>
    execFileSync('bash', [INSTALL, 'testhandle', '--dry-run', ...extra], {
      env: { ...process.env, CLAUDETUNNEL_HOME: home },
      encoding: 'utf8',
    });

  it('copies the bundled CLI to the state folder and runs the daemon from there', () => {
    const out = dryRun();
    assert.ok(out.includes(`[dry-run] cp ${join(PLUGIN, 'bin', 'claudetunnel.mjs')} ${join(home, 'bin', 'claudetunnel.mjs')}`), out);
    const plist = out.split('\n').filter((l) => l.includes('daemon') || l.includes(join(home, 'bin')));
    assert.ok(plist.some((l) => l.includes(join(home, 'bin', 'claudetunnel.mjs'))), out);
  });

  it('initialises the handle with the bundled CLI, not tsx', () => {
    const out = dryRun();
    assert.ok(out.includes(`[dry-run] node ${join(home, 'bin', 'claudetunnel.mjs')} init testhandle`), out);
    assert.ok(!out.includes('tsx'), out);
  });

  it('adds no MCP entries, because the plugin provides them', () => {
    const out = dryRun();
    assert.ok(!out.includes('claude mcp'), out);
  });

  it('with --watch, creates the watcher folder and prints how to start the watcher', () => {
    const out = dryRun('--watch');
    assert.ok(out.includes(`[dry-run] mkdir -p ${join(home, 'watcher')}`), out);
    assert.ok(out.includes('--dangerously-load-development-channels plugin:claudetunnel@claudetunnel'), out);
  });

  it('without --watch, no watcher folder is planned', () => {
    assert.ok(!dryRun().includes('watcher'), dryRun());
  });

  it('reports that nothing was changed', () => {
    assert.ok(dryRun().includes('dry run: nothing was changed'));
  });
});

describe('scripts parse', () => {
  it('install.sh and uninstall.sh pass bash -n', () => {
    execFileSync('bash', ['-n', INSTALL]);
    execFileSync('bash', ['-n', UNINSTALL]);
  });
});
