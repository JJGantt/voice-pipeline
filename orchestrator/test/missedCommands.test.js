// The backstop's check for a commands channel deaf while SUBSCRIBED (commands.js checkMissed): commands the
// dispatcher took back from this Mac since the channel subscribed are reported once and the channel rebuilt.
import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.SUPABASE_URL ||= 'http://supabase.test';
process.env.SUPABASE_KEY ||= 'k';
const { checkMissed, awakeAt, noteBeat } = await import('../src/missed.js');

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
  const { v, errs } = await capture(() => checkMissed(r, { awakeAt: () => true, missedCommands: async (since) => {
    asked = since; return [{ id: 'a', kind: 'open_session' }, { id: 'b', kind: 'follow_up' }]; } }));
  assert.equal(v, true);
  assert.equal(asked, '2026-12-05T13:39:00.000Z');
  assert.equal(r.rejoins, 1);
  assert.equal(errs.length, 1);
  assert.match(errs[0], /2 command\(s\) for this Mac went unclaimed.*open_session, follow_up/);
});

test('on the Pi it names the Pi', async () => {
  const r = rt(Date.parse('2026-12-30T22:31:49Z'));
  const { errs } = await capture(() => checkMissed(r, { awakeAt: () => true, missedCommands: async () => [{ kind: 'follow_up' }] }, { tag: 'pi-desk', here: 'Pi' }));
  assert.equal(r.rejoins, 1);
  assert.match(errs[0], /^\[pi-desk\] 1 command\(s\) for this Pi went unclaimed/);
});

test('no take-backs: nothing reported, channel left alone', async () => {
  const r = rt(Date.now());
  const { v, errs } = await capture(() => checkMissed(r, { awakeAt: () => true, missedCommands: async () => [] }));
  assert.equal(v, false); assert.equal(r.rejoins, 0); assert.deepEqual(errs, []);
});

test('a channel not subscribed is not asked about (the tight poll is already on)', async () => {
  const r = rt(0);
  let called = false;
  const { v } = await capture(() => checkMissed(r, { awakeAt: () => true, missedCommands: async () => { called = true; return [{}]; } }));
  assert.equal(v, false); assert.equal(called, false); assert.equal(r.rejoins, 0);
});

test('commands sent while this Mac slept are not a deaf channel', async () => {
  const r = rt(Date.parse('2026-12-22T19:00:00Z'));
  noteBeat(Date.parse('2026-12-22T19:52:36Z'));   // a dark wake's one beat
  noteBeat(Date.parse('2026-12-22T20:10:00Z'));   // properly awake later
  const slept = [{ kind: 'open_session', created: '2026-12-22T19:52:52.885+00:00' },
                 { kind: 'open_session', created: '2026-12-22T19:53:14.397+00:00' }];
  const quiet = await capture(() => checkMissed(r, { awakeAt, missedCommands: async () => slept }));
  assert.equal(quiet.v, false); assert.equal(r.rejoins, 0); assert.deepEqual(quiet.errs, []);
  const missed = { kind: 'follow_up', created: '2026-12-22T20:09:45+00:00' };
  const loud = await capture(() => checkMissed(r, { awakeAt, missedCommands: async () => [...slept, missed] }));
  assert.equal(loud.v, true); assert.equal(r.rejoins, 1);
  assert.match(loud.errs[0], /1 command\(s\).*\(follow_up\)/);
});

test('the query finds a take-back however its detail starts, and only the Mac\'s', async () => {
  const { missedCommands } = await import('../src/supabase.js');
  const real = globalThis.fetch;
  let url;
  globalThis.fetch = async (u) => { url = new URL(u); return new Response('[]'); };
  try { await missedCommands('2026-12-22T19:00:00Z'); } finally { globalThis.fetch = real; }
  const like = new RegExp(`^${url.searchParams.get('detail').replace(/^like\./, '').replaceAll('*', '.*')}$`);
  assert.match('rerouted: no answer from the Mac in 20s', like);
  assert.match('handed to Fly as 0d59e706 — no answer from the Mac in 20s', like);
  assert.equal(url.searchParams.get('payload->>target'), 'eq.mac');
});
