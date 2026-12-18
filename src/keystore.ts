import { execFileSync, spawnSync } from 'node:child_process';

/**
 * Private identity storage. On macOS the identity is kept in the login Keychain, one item per state file.
 * Elsewhere, or with CLAUDETUNNEL_KEYSTORE=file (used by the tests), the state file keeps it as before.
 */
const SERVICE = 'claudetunnel';

export function keychainAvailable(): boolean {
  return process.platform === 'darwin' && process.env.CLAUDETUNNEL_KEYSTORE !== 'file';
}

/** Double-quotes a value for `security -i`, escaping backslashes and quotes. */
const quote = (value: string): string => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

export function keychainGet(account: string): string | undefined {
  try {
    return execFileSync('security', ['find-generic-password', '-s', SERVICE, '-a', account, '-w'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).replace(/\n$/, '');
  } catch {
    return undefined;
  }
}

/** The value goes in on stdin through `security -i`, so it never appears in a process argument list. */
export function keychainSet(account: string, value: string): void {
  const line = `add-generic-password -U -s ${quote(SERVICE)} -a ${quote(account)} -w ${quote(value)}\n`;
  const res = spawnSync('security', ['-i'], { input: line, encoding: 'utf8' });
  if (res.status !== 0 || keychainGet(account) !== value) {
    throw new Error(`keychain write failed for ${account}: ${res.stderr || res.stdout}`.trim());
  }
}

export function keychainDelete(account: string): void {
  spawnSync('security', ['delete-generic-password', '-s', SERVICE, '-a', account], { stdio: 'ignore' });
}
