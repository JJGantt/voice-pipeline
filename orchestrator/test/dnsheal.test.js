import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDnsHeal } from '../src/dnsheal.js';

const HOST = 'db.example';
// `cached`: the system holds a wrong "no such name", which a reset clears unless `sticks`.
function mac({ cached = true, online = true, sticks = false, tsDns = true, platform = 'darwin', resetFails = false } = {}) {
  const m = { resets: 0, warns: [], errors: [], t: 0, cached };
  m.heal = createDnsHeal({
    platform, now: () => m.t,
    servers: async () => { if (!online) throw new Error('ETIMEOUT'); return true; },
    system: async () => { if (m.cached || !online) throw new Error('ENOTFOUND'); return true; },
    tailscaleDns: async () => tsDns,
    reset: async () => { m.resets++; if (resetFails) throw new Error('exit 1'); if (!sticks) m.cached = false; },
    log: { warn: (s) => m.warns.push(s), error: (s) => m.errors.push(s) },
  });
  return m;
}

test('a wrong cached answer is cleared and counted', async () => {
  const m = mac();
  assert.equal(await m.heal(HOST, 'ENOTFOUND'), 'fixed');
  assert.deepEqual([m.resets, m.warns.length, m.errors.length], [1, 1, 0]);
});

test('nothing is touched when the cache is not the fault', async () => {
  for (const [opts, code] of [[{ online: false }, 'ENOTFOUND'], [{ cached: false }, 'ENOTFOUND'],
    [{}, 'ECONNRESET'], [{}, undefined], [{ platform: 'linux' }, 'ENOTFOUND']]) {
    const m = mac(opts);
    assert.equal(await m.heal(HOST, code), null);
    assert.deepEqual([m.resets, m.warns.length, m.errors.length], [0, 0, 0]);
  }
});

test('a reset that does not work is an error, and is retried only after five minutes', async () => {
  for (const opts of [{ sticks: true }, { resetFails: true }]) {
    const m = mac(opts);
    assert.equal(await m.heal(HOST, 'ENOTFOUND'), 'failed');
    assert.equal(m.errors.length, 1);
    m.t = 30000;
    assert.equal(await m.heal(HOST, 'ENOTFOUND'), null);
    m.t = 300000;
    await m.heal(HOST, 'ENOTFOUND');
    assert.equal(m.resets, 2);
  }
});

test('Tailscale DNS that is off is left off, and said', async () => {
  const m = mac({ tsDns: false });
  assert.equal(await m.heal(HOST, 'ENOTFOUND'), 'failed');
  assert.deepEqual([m.resets, m.errors.length], [0, 1]);
});

test('two failures at once reset once', async () => {
  const m = mac();
  assert.deepEqual(await Promise.all([m.heal(HOST, 'ENOTFOUND'), m.heal(HOST, 'ENOTFOUND')]), ['fixed', null]);
  assert.equal(m.resets, 1);
});
