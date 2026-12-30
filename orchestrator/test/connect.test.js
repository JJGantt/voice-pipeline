import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';

test('a connect slower than Node\'s 250 ms default is waited for, and the next address still fits in a /live beat', async () => {
  const { CONNECT_ATTEMPT_MS } = await import('../src/connect.js');
  assert.equal(net.getDefaultAutoSelectFamilyAttemptTimeout(), CONNECT_ATTEMPT_MS);
  assert.ok(CONNECT_ATTEMPT_MS >= 1000 && CONNECT_ATTEMPT_MS < 5000);
});

test('both desk hosts load it', () => {
  for (const f of ['../src/server.js', '../../pi-desk/index.js']) {
    assert.match(fs.readFileSync(new URL(f, import.meta.url), 'utf8'), /^import '.*\/connect\.js';/m, f);
  }
});
