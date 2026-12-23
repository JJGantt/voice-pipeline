import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BEAT_WAIT_MS, reportUnanswered, takeBack, unansweredSince } from '../macConfirm.js';

/** One desk_commands row behind the PostgREST calls takeBack makes. */
function table(status) {
  const row = { status, detail: null, claimed_by: null };
  const seen = [];
  const sb = async (path, init) => {
    if (path.includes('status=eq.pending') && row.status !== 'pending') return [];
    Object.assign(row, JSON.parse(init.body));
    seen.push(row.status);
    return [row];
  };
  return { row, seen, sb };
}
const cmd = { id: 'c1', kind: 'open_session', payload: { name: 'root', prompt: 'hi', path: '~', target: 'mac' } };
const opts = (t, send) => ({ sb: t.sb, send, worker: 'pi-desk', seconds: 20 });
// data-layer desk.ts and status-hub failover.js parseHandoff: how a dispatcher follows a handed-on command.
const HANDOFF = /^handed to (?:the )?(Mac|Pi|Fly)(?: machine)? as (\S+)(?: — (.*))?/;

test('an unclaimed command goes to Fly once and ends as a handoff the dispatcher follows', async () => {
  const t = table('pending'), sent = [];
  const to = await takeBack(cmd, opts(t, async (kind, payload) => { sent.push([kind, payload]); return 'f1'; }));
  assert.equal(to, 'f1');
  assert.equal(sent.length, 1);
  assert.equal(sent[0][1].target, 'fly');
  assert.equal(sent[0][1].path, undefined);
  assert.deepEqual(t.seen, ['running', 'done'], 'never an error: the dispatcher would send it to Fly again');
  assert.deepEqual(HANDOFF.exec(t.row.detail).slice(1), ['Fly', 'f1', 'no answer from the Mac in 20s']);
});

test('a command the Mac or the dispatcher already has is left alone', async () => {
  for (const status of ['running', 'done', 'error']) {
    const t = table(status);
    assert.equal(await takeBack(cmd, opts(t, async () => assert.fail('sent'))), null);
    assert.equal(t.row.status, status);
  }
});

test('Fly refusing it ends the command as an error, so the dispatcher routes it on', async () => {
  const t = table('pending');
  await assert.rejects(takeBack(cmd, opts(t, async () => { throw new Error('Fly did not wake'); })), /did not wake/);
  assert.equal(t.row.status, 'error');
  assert.match(t.row.detail, /Fly did not wake/);
});

test('the Mac counts as away once it has missed a command since its last beat', async () => {
  let asked;
  const ask = (rows) => unansweredSince('2026-12-22 19:52:36.958+00', async (p) => { asked = p; return rows; });
  assert.equal(await ask([{ id: 'x' }]), true);
  const q = new URL(`http://x/${asked}`).searchParams;
  assert.equal(q.get('created'), 'gt.2026-12-22 19:52:36.958+00');
  assert.equal(q.get('detail'), 'like.*no answer from the Mac*');
  assert.equal(await ask([]), false);
});

/** What reportUnanswered logs for a command sent at `SENT` and taken back 20 s later. */
const SENT = Date.parse('2026-12-23T00:23:42Z');
async function report(read) {
  const out = [], slept = [];
  await reportUnanswered('no answer', SENT, {
    sb: read, now: () => SENT + 20_000, sleep: async (ms) => { slept.push(ms); },
    log: { warn: (m) => out.push(['warn', m]), error: (m) => out.push(['error', m]) },
  });
  assert.deepEqual(slept, [BEAT_WAIT_MS - 20_000], 'waits for the beat an awake Mac would send');
  assert.equal(out.length, 1);
  return out[0][0];
}

test('a command missed by a sleeping Mac is an occurrence', async () => {
  assert.equal(await report(async () => [{ last_seen: '2026-12-23 00:23:09.96+00' }]), 'warn');
});

test('a command missed by a Mac still beating, or of unknown state, is an error', async () => {
  assert.equal(await report(async () => [{ last_seen: '2026-12-23 00:24:10+00' }]), 'error');
  assert.equal(await report(async () => []), 'error');
  assert.equal(await report(async () => { throw new Error('503'); }), 'error');
});
