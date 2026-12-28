import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sendToFly } from '../src/tofly.js';

const beating = { last_seen: new Date().toISOString(), info: {} };
const row = (o = {}) => ({ id: 'mac-1', worker: 'desk', status: 'evicted', repo: 'root', claude_session_id: 'c', transcript_path: '/t', ...o });
function world(t, rows, over = {}) {
  t.mock.method(console, 'error', () => {});
  const w = { rows, sent: [], done: [], ended: [], dead: [], marks: [] };
  w.io = { from: 'mac', worker: 'desk', tag: 't',
    readRow: async (id) => { const r = rows.find((x) => x.id === id); return r ? { ...r } : null; },
    residents: async (c) => rows.filter((r) => r.claude_session_id === c && r.status === 'resident').map((r) => ({ ...r })),
    patchIf: async (id, status, p) => { const r = rows.find((x) => x.id === id); if (r.status !== status) return []; Object.assign(r, p); w.marks.push([id, p.status]); return [r]; },
    presence: async () => beating, mirrorUp: async () => {}, wakeFly: async () => {},
    insert: async (kind, payload) => { w.sent.push({ kind, ...payload }); return 'n1'; },
    recordDone: async (c, d) => { w.done.push(d); }, finish: async (id, s, d) => { w.ended.push([s, d]); },
    deadLetter: async (c, why) => { w.dead.push(why); }, ...over };
  return w;
}
const cmd = (kind, payload) => ({ id: 'cmd1', kind, payload });
const send = (w, kind = 'resume_session') => sendToFly(cmd(kind, { session: 'mac-1', prompt: 'go' }), 'late', 'expired', w.io);

test('a parked session late to resume goes to Fly with its words, marked moved', async (t) => {
  const w = world(t, [row()]);
  await send(w);
  assert.deepEqual([w.sent[0].kind, w.sent[0].target, w.sent[0].prompt], ['resume_mirrored', 'fly', 'go']);
  assert.equal(w.rows[0].status, 'transferred');
  assert.match(w.done[0], /^handed to Fly as n1/);
});

test('a conversation already running on another machine gets the words there, not a second copy', async (t) => {
  const w = world(t, [row(), row({ id: 'hub-1', worker: 'pi-desk', status: 'resident' })]);
  await send(w, 'follow_up');
  assert.deepEqual([w.sent.length, w.sent[0].kind, w.sent[0].target, w.sent[0].session, w.sent[0].msg], [1, 'follow_up', 'pi', 'hub-1', 'cmd1']);
  assert.deepEqual(w.marks, []);
  assert.match(w.done[0], /^handed to the Pi as n1/);
});

test('a copy on a machine that stopped beating is given up and the conversation resumed on Fly', async (t) => {
  const w = world(t, [row(), row({ id: 'hub-1', worker: 'pi-desk', status: 'resident' })], { presence: async () => null });
  await send(w, 'follow_up');
  assert.equal(w.sent[0].kind, 'resume_mirrored');
  assert.deepEqual(w.rows.map((r) => r.status), ['transferred', 'transferred']);
});

test('a row another machine takes between the read and the mark is read again, and its new holder gets the words', async (t) => {
  const rows = [row()];
  const w = world(t, rows, { mirrorUp: async () => {
    if (rows.length === 1) { rows[0].status = 'transferred'; rows.push(row({ id: 'hub-2', worker: 'pi-desk', status: 'resident' })); } } });
  await send(w);
  assert.deepEqual(w.sent.map((s) => [s.kind, s.session]), [['follow_up', 'hub-2']]);
});

test('Fly not waking marks nothing and keeps the words', async (t) => {
  const w = world(t, [row()], { wakeFly: async () => { throw new Error('502'); } });
  await send(w);
  assert.equal(w.rows[0].status, 'evicted');
  assert.equal(w.dead.length, 1);
  assert.equal(w.ended[0][0], 'expired');
});

test('a move that could not be asked for puts the row back', async (t) => {
  const w = world(t, [row()], { insert: async () => { throw new Error('503'); } });
  await send(w);
  assert.equal(w.rows[0].status, 'evicted');
  assert.equal(w.dead.length, 1);
});

test('a Codex conversation cannot move, so its words are kept in a dead letter', async (t) => {
  const w = world(t, [row({ agent: 'codex' })]);
  await send(w, 'follow_up');
  assert.equal(w.sent.length, 0);
  assert.equal(w.dead.length, 1);
});
