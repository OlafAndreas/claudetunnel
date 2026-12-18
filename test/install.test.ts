import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const INSTALL = join(ROOT, 'scripts', 'install.sh');
const UNINSTALL = join(ROOT, 'scripts', 'uninstall.sh');

describe('installer (dry run, no changes made)', () => {
  let home: string;
  let watchDir: string;

  before(() => {
    home = mkdtempSync(join(tmpdir(), 'claudetunnel-install-'));
    watchDir = join(home, 'watcher');
  });
  after(() => rmSync(home, { recursive: true, force: true }));

  const dryRun = (...extra: string[]) =>
    execFileSync('bash', [INSTALL, 'testhandle', '--dry-run', '--watch-dir', watchDir, ...extra], {
      env: { ...process.env, CLAUDETUNNEL_HOME: home },
      encoding: 'utf8',
    });

  it('user-scope tools entry never carries --watch', () => {
    const out = dryRun('--watch');
    const userAdd = out.split('\n').find((l) => l.includes('mcp add --scope user claudetunnel '));
    assert.ok(userAdd, 'user-scope claudetunnel add is planned');
    assert.ok(!userAdd.includes('--watch'), userAdd);
  });

  it('with --watch, the watcher entry is a project-scope add in the watcher folder', () => {
    const out = dryRun('--watch');
    const watcherAdd = out.split('\n').find((l) => l.includes('mcp add --scope project claudetunnel'));
    assert.ok(watcherAdd, 'project-scope watcher add is planned');
    assert.ok(watcherAdd.includes(`cd '${watchDir}'`), watcherAdd);
    assert.ok(watcherAdd.endsWith("'testhandle' --watch"), watcherAdd);
  });

  it('without --watch, no watcher entry is planned', () => {
    const out = dryRun();
    assert.ok(!out.includes('--scope project'), out);
  });

  it('always plans the skills entry on its own name', () => {
    const out = dryRun();
    assert.ok(out.split('\n').some((l) => l.includes('mcp add --scope user claudetunnel-skills') && l.endsWith(' skills')));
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
