import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeFinish, forgetRows, perSession, settleClaims } from '../finish.js';

const quiet = { log() {}, error() {} };
const noSleep = async () => {};

test('a failed write is tried again and the command ends as it was meant to', async () => {
  const calls = [];
  const sb = async (p, init) => { calls.push(JSON.parse(init.body).status); if (calls.length < 3) throw new Error('503'); };
  const { finish, ranUnrecorded } = makeFinish(sb, { log: quiet, sleep: noSleep });
  await finish('c1', 'done', 'launched');
  assert.deepEqual(calls, ['done', 'done', 'done']);
  assert.equal(ranUnrecorded.size, 0);
});

test("a 'done' that cannot be written is reported, remembered, and never sent on as abandoned", async () => {
  const errors = [];
  let down = true;
  const sb = async (p) => { if (down) throw new Error('503'); return p.startsWith('desk_sessions') ? [] : null; };
  const { finish, ranAlready, ranUnrecorded } = makeFinish(sb, { log: { log() {}, error: (m) => errors.push(m) }, sleep: noSleep });
  await finish('c1', 'done', 'tmux hub-x');
  assert.equal(errors.length, 1);
  down = false;
  assert.equal(await ranAlready({ id: 'c1' }), 'tmux hub-x');
  await finish('c1', 'done', 'tmux hub-x', { tries: 1 });
  assert.equal(ranUnrecorded.size, 0);
});

test('an error that cannot be written is not remembered as work that ran', async () => {
  const { finish, ranUnrecorded } = makeFinish(async () => { throw new Error('503'); }, { log: quiet, sleep: noSleep });
  await finish('c1', 'error', 'no room');
  assert.equal(ranUnrecorded.size, 0);
});

test('a claimed command whose session exists ran; one with no trace did not', async () => {
  const sb = async (p) => (p.includes('command_id=eq.ran') ? [{ id: 'hub-x' }] : []);
  const { ranAlready } = makeFinish(sb, { log: quiet });
  assert.match(await ranAlready({ id: 'ran' }), /^ran/);
  assert.equal(await ranAlready({ id: 'never' }), null);
});

test("a swept row takes its conversation's mirror only when no other row names that conversation", async () => {
  const rows = new Map([['old-moved', 'conv-live'], ['live', 'conv-live'], ['old-last', 'conv-dead']]);
  const reset = [];
  const sb = async (p, init) => {
    if (init?.method === 'DELETE') { rows.delete(decodeURIComponent(/id=eq\.([^&]+)/.exec(p)[1])); return null; }
    const conv = decodeURIComponent(/claude_session_id=eq\.([^&]+)/.exec(p)[1]);
    const not = decodeURIComponent(/id=neq\.([^&]+)/.exec(p)[1]);
    return [...rows].filter(([id, c]) => c === conv && id !== not).map(([id]) => ({ id }));
  };
  await forgetRows([{ id: 'old-moved', claude_session_id: 'conv-live' }, { id: 'old-last', claude_session_id: 'conv-dead' }],
                   'closed', { sb, mirrorReset: async (c) => reset.push(c), log: quiet });
  assert.deepEqual(reset, ['conv-dead']);
  assert.deepEqual([...rows.keys()], ['live']);
});

test('a row whose mirror could not be checked is kept for the next sweep', async () => {
  const deleted = [];
  const sb = async (p, init) => { if (init?.method === 'DELETE') { deleted.push(p); return null; } throw new Error('503'); };
  await forgetRows([{ id: 'r', claude_session_id: 'c' }], 'closed', { sb, mirrorReset: async () => {}, log: quiet });
  assert.deepEqual(deleted, []);
});

test('work for one session keeps its order, a failure included, and holds up no other session', async () => {
  const run = perSession();
  const order = [];
  let release;
  const held = run('a', () => new Promise((r) => { release = r; }).then(() => { order.push('a1'); throw new Error('no'); }));
  held.catch(() => {});
  const second = run('a', async () => { order.push('a2'); });
  await run('b', async () => { order.push('b1'); });
  assert.deepEqual(order, ['b1']);
  release();
  await second;
  assert.deepEqual(order, ['b1', 'a1', 'a2']);
});

async function settle(rows, { inHand = [], ran = {}, refused = [] } = {}) {
  const got = [];
  await settleClaims(rows.map((id) => ({ id })), {
    inHand: (id) => inHand.includes(id), ranAlready: async (c) => ran[c.id] ?? null,
    refuse: async (c) => { if (refused.includes(c.id)) got.push([c.id, 'refused']); return refused.includes(c.id); },
    finish: async (id, status) => got.push([id, status]), sendOn: async (c) => got.push([c.id, 'fly']) });
  return got;
}

test('an abandoned claim is sent on once, unless its signature is refused', async () => {
  assert.deepEqual(await settle(['a', 'b'], { refused: ['b'] }), [['a', 'fly'], ['b', 'refused']]);
});

test('a command that ran is done however old its signature is by the time that can be written', async () => {
  assert.deepEqual(await settle(['a'], { ran: { a: 'tmux hub-x' }, refused: ['a'] }), [['a', 'done']]);
});

test('a follow-up still waiting its turn here is not sent to another machine', async () => {
  assert.deepEqual(await settle(['a', 'b'], { inHand: ['a'] }), [['b', 'fly']]);
});
