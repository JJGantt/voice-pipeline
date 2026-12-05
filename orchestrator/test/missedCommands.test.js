// The backstop's check for a commands channel deaf while SUBSCRIBED (commands.js checkMissed): commands the
// dispatcher took back from this Mac since the channel subscribed are reported once and the channel rebuilt.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.SUPABASE_URL ||= 'http://supabase.test';
process.env.SUPABASE_KEY ||= 'k';
const { checkMissed } = await import('../src/missed.js');

function rt(subscribedAt) {
  const r = { rejoins: 0, subscribedAt: () => subscribedAt, rejoin() { r.rejoins += 1; } };
  return r;
}
function capture(fn) {
  const errs = [], orig = console.error;
  console.error = (m) => errs.push(String(m));
  return fn().finally(() => { console.error = orig; }).then((v) => ({ v, errs }));
}

test('a take-back since the channel subscribed is an error and rebuilds the channel', async () => {
  const r = rt(Date.parse('2026-12-05T13:39:00Z'));
  let asked = null;
  const { v, errs } = await capture(() => checkMissed(r, { missedCommands: async (since) => {
    asked = since; return [{ id: 'a', kind: 'open_session' }, { id: 'b', kind: 'follow_up' }]; } }));
  assert.equal(v, true);
  assert.equal(asked, '2026-12-05T13:39:00.000Z');
  assert.equal(r.rejoins, 1);
  assert.equal(errs.length, 1);
  assert.match(errs[0], /2 command\(s\) for this Mac went unclaimed.*open_session, follow_up/);
});

test('no take-backs: nothing reported, channel left alone', async () => {
  const r = rt(Date.now());
  const { v, errs } = await capture(() => checkMissed(r, { missedCommands: async () => [] }));
  assert.equal(v, false); assert.equal(r.rejoins, 0); assert.deepEqual(errs, []);
});

test('a channel not subscribed is not asked about (the tight poll is already on)', async () => {
  const r = rt(0);
  let called = false;
  const { v } = await capture(() => checkMissed(r, { missedCommands: async () => { called = true; return [{}]; } }));
  assert.equal(v, false); assert.equal(called, false); assert.equal(r.rejoins, 0);
});
