import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { keychainAvailable, keychainDelete, keychainGet, keychainSet } from '../src/keystore.js';

describe('macOS Keychain store', { skip: process.platform !== 'darwin' }, () => {
  it('round-trips a value under its own account and deletes it', () => {
    assert.ok(keychainAvailable());
    const account = `/tmp/claudetunnel-keystore-test-${process.pid}-${Date.now()}.json`;
    const value = JSON.stringify({ quote: 'a"b', slash: 'c\\d', b64: 'AbC+/=' });
    try {
      keychainSet(account, value);
      assert.equal(keychainGet(account), value);
      keychainSet(account, 'updated');
      assert.equal(keychainGet(account), 'updated');
    } finally {
      keychainDelete(account);
    }
    assert.equal(keychainGet(account), undefined);
  });
});
