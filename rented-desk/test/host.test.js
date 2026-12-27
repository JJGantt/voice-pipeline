// What the rented Mac's host does with a command, a finished turn, a crash and a restart. The database, claude and
// git are stand-ins; the signatures are real.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto, { randomUUID } from 'node:crypto';
import { signCommand } from '../../orchestrator/src/desksign.js';
import { Host, rowId, MAX_SESSIONS, IDLE_MS, LATE_MS } from '../host.js';

const seed = (n) => Buffer.alloc(32, n).toString('base64url');
const pubOf = (s) => crypto.createPublicKey(crypto.createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(s, 'base64url')]), format: 'der', type: 'pkcs8',
})).export({ format: 'der', type: 'spki' }).subarray(12).toString('base64url');
const signers = { hub: pubOf(seed(7)) };

function world({ sessions = [], free = 80 } = {}) {
  const w = { t: Date.now(), queue: [], finished: {}, rows: [], procs: [], errors: [], sessions, free, login: new Date(Date.now() + 864e5).toISOString(), handed: null, beats: [] };
  const db = {
    claim: async () => w.queue.splice(0),
    finish: async (id, ok, detail) => { w.finished[id] = { ok, detail }; return true; },
    publish: async (session, x) => { w.rows.push({ session, ...x }); return true; },
    sessions: async () => w.sessions,
    beat: async (n, mem, login) => { w.beats.push([n, mem, login]); },
  };
  const start = (opts, on) => {
    const p = { ...opts, on, sent: [], interrupts: 0, stopped: false,
      send: (id, text) => p.sent.push({ id, text }), interrupt: () => { p.interrupts += 1; }, stop: async () => { p.stopped = true; on.exit('stopped'); } };
    w.procs.push(p);
    return p;
  };
  const work = { prepare: async (s) => `/work/${s}`, handBack: async () => { if (w.handed instanceof Error) throw w.handed; return w.handed; } };
  w.relistens = 0;
  w.host = new Host({ relisten: () => { w.relistens += 1; }, db, start, work, freePct: async () => w.free, loginExpires: () => w.login, now: () => w.t, signers,
    log: { log() {}, warn() {}, error: (m) => w.errors.push(m) } });
  w.send = async (kind, payload, over = {}) => {
    const row = { id: randomUUID(), kind, payload: { target: 'rented', ...payload }, created: new Date(w.t).toISOString() };
    row.token = signCommand(row, { key: seed(7), now: w.t });
    Object.assign(row, over);
    w.queue.push(row);
    await w.host.drain();
    return { id: row.id, ...w.finished[row.id] };
  };
  w.open = (over = {}) => w.send('open_session', { name: 'non-local-frame', label: 'Fix it', prompt: 'please', model: 'sonnet', ...over });
  return w;
}

describe('a command', () => {
  test('opens a session under its own id, with its words and model, and is answered', async () => {
    const w = world();
    const r = await w.open();
    assert.deepEqual([r.ok, r.detail], [true, `launched ${rowId(r.id)}`]);
    const p = w.procs[0];
    assert.deepEqual([p.session, p.dir, p.model, p.resume, p.sent], [r.id, `/work/${r.id}`, 'sonnet', false, [{ id: r.id, text: 'please' }]]);
    assert.deepEqual(w.rows.at(-1), { session: r.id, resident: true, working: true });
  });
  const refused = {
    'unsigned': [{}, { token: null }],
    'changed after signing': [{}, { payload: { target: 'rented', name: 'non-local-frame', prompt: 'other words' } }],
    'for another machine': [{ target: 'pi' }],
    'for another repo': [{ name: 'health' }],
    'incident work': [{ label: 'Incident: x' }],
    'waiting too long': [{}, { created: new Date(Date.now() - LATE_MS - 5e3).toISOString() }],
  };
  for (const [what, [payload, over]] of Object.entries(refused)) {
    test(`${what}: refused, reported, nothing started`, async () => {
      const w = world();
      const r = await w.send('open_session', { name: 'non-local-frame', prompt: 'x', ...payload }, over);
      assert.equal(r.ok, false);
      assert.match(r.detail, /^refused/);
      assert.equal(w.procs.length, 0);
      assert.equal(w.errors.length, 1);
    });
  }
  test('one the bell never rang for, left while it was subscribed, is reported and the bell joined again', async () => {
    const w = world();
    w.host.channel(w.t - 60e3);
    const r = await w.send('open_session', { name: 'non-local-frame', prompt: 'x' }, { created: new Date(w.t - 30e3).toISOString() });
    assert.equal(r.ok, true);
    assert.equal(w.relistens, 1);
    assert.match(w.errors[0], /deaf while SUBSCRIBED/);
  });
  test('one the bell rang for, or left while the bell was down, is not', async () => {
    const w = world();
    w.host.channel(w.t - 10e3);
    await w.send('open_session', { name: 'non-local-frame', prompt: 'x' }, { created: new Date(w.t - 30e3).toISOString() });
    w.host.channel(w.t - 60e3);
    const id = randomUUID();
    w.host.rang(id);
    w.queue.push({ id, kind: 'open_session', payload: {}, created: new Date(w.t - 30e3).toISOString() });
    await w.host.drain();
    assert.equal(w.relistens, 0);
  });
  test('one taken in time is not late for having waited behind a slow one in its batch', async () => {
    const w = world();
    const mk = () => { const row = { id: randomUUID(), kind: 'open_session', payload: { target: 'rented', name: 'non-local-frame', prompt: 'x' }, created: new Date(w.t).toISOString() };
      row.token = signCommand(row, { key: seed(7), now: w.t }); return row; };
    const [a, b] = [mk(), mk()];
    const slow = w.host.work.prepare;
    w.host.work.prepare = async (s) => { if (s === a.id) w.t += LATE_MS + 60e3; return slow(s); };
    w.queue.push(a, b);
    await w.host.drain();
    assert.equal(w.finished[b.id].ok, true, w.finished[b.id].detail);
  });
  test('signed by a key it does not know is refused', async () => {
    const w = world();
    const row = { id: randomUUID(), kind: 'open_session', payload: { target: 'rented', name: 'non-local-frame', prompt: 'x' }, created: new Date().toISOString() };
    row.token = signCommand(row, { key: seed(9) });
    w.queue.push(row);
    await w.host.drain();
    assert.match(w.finished[row.id].detail, /bad signature/);
    assert.equal(w.procs.length, 0);
  });
  test('of any other kind is refused', async () => {
    const w = world();
    const { id } = await w.open();
    for (const kind of ['resume_mirrored', 'evacuate', 'transfer_session', 'show_session']) {
      assert.match((await w.send(kind, { session: rowId(id), claude_session_id: id })).detail, /does not run here/);
    }
  });
  test("for another machine's session is refused, as is a path dressed as one", async () => {
    const w = world();
    for (const session of ['hub-data-layer-x', 'hub-non-local-frame-../../x', undefined]) {
      assert.match((await w.send('follow_up', { session, prompt: 'x' })).detail, /not one of this machine/);
    }
  });
  test('arriving during a pass is taken by the same pass', async () => {
    const w = world();
    const a = w.open(); const b = w.open();
    await Promise.all([a, b]);
    assert.equal(w.procs.length, 2);
  });
});

describe('room', () => {
  test('an idle session is parked for new work; when all are working the work is turned away without an error', async () => {
    const w = world();
    const first = await w.open();
    for (let i = 1; i < MAX_SESSIONS; i++) await w.open();
    const r = await w.open();
    assert.deepEqual([r.ok, w.errors], [false, []]);
    await w.procs[0].on.result('done');
    assert.equal((await w.open()).ok, true);
    assert.equal(w.procs[0].stopped, true);
    assert.equal(w.host.running.has(first.id), false);
  });
  test('with no Claude login, or one that has ended, it is turned away and reported', async () => {
    for (const login of [null, new Date(Date.now() - 1e3).toISOString()]) {
      const w = world();
      w.login = login;
      assert.match((await w.open()).detail, /Claude login/);
      assert.deepEqual([w.procs.length, w.errors.length], [0, 1]);
    }
  });
  test('too little free memory turns it away', async () => {
    const w = world({ free: 10 });
    assert.match((await w.open()).detail, /10% of its memory/);
    assert.equal(w.procs.length, 0);
  });
});

describe('a turn', () => {
  test("its reply is published against the words it answers, with what was handed back", async () => {
    const w = world();
    const { id } = await w.open();
    w.procs[0].on.took(id);
    w.handed = `bin/take-rented ${id}`;
    await w.procs[0].on.result('All fixed.');
    assert.deepEqual(w.rows.at(-1), { session: id, resident: true, working: false, answers: id, reply: `All fixed.\n\nbin/take-rented ${id}` });
  });
  test('words sent while it works keep it working, and the next reply answers them', async () => {
    const w = world();
    const { id } = await w.open();
    w.procs[0].on.took(id);
    const f = await w.send('follow_up', { session: rowId(id), prompt: 'and this' });
    await w.procs[0].on.result('one');
    assert.deepEqual([w.rows.at(-1).answers, w.rows.at(-1).working], [id, true]);
    w.procs[0].on.took(f.id);
    await w.procs[0].on.result('two');
    assert.deepEqual([w.rows.at(-1).answers, w.rows.at(-1).working], [f.id, false]);
  });
  test('commits that could not be handed back are reported, and the reply still arrives', async () => {
    const w = world();
    await w.open();
    w.handed = new Error('no network');
    await w.procs[0].on.result('ok');
    assert.equal(w.rows.at(-1).reply, 'ok');
    assert.match(w.errors[0], /handing back/);
  });
  test('is stopped by an interrupt, and the session stays', async () => {
    const w = world();
    const { id } = await w.open();
    assert.equal((await w.send('interrupt_session', { session: rowId(id) })).ok, true);
    assert.deepEqual([w.procs[0].interrupts, w.host.running.size], [1, 1]);
    await w.procs[0].on.result('[diagnostic]', true);
    assert.deepEqual([w.rows.at(-1).reply, w.errors], ['Stopped', []]);
  });
  test('that claude fails by itself is reported, and what it said is the reply', async () => {
    const w = world();
    await w.open();
    await w.procs[0].on.result('API error', true);
    assert.equal(w.rows.at(-1).reply, 'API error');
    assert.equal(w.errors.length, 1);
  });
});

describe('closing and coming back', () => {
  test('ended by request: parked, no error; words for it resume the same conversation', async () => {
    const w = world();
    const { id } = await w.open();
    assert.equal((await w.send('end_session', { session: rowId(id) })).ok, true);
    assert.deepEqual([w.rows.at(-1).resident, w.errors], [false, []]);
    w.sessions = [{ session: id, resident: false, working: false, model: 'haiku' }];
    assert.equal((await w.send('follow_up', { session: rowId(id), prompt: 'more' })).ok, true);
    assert.deepEqual([w.procs[1].resume, w.procs[1].session, w.procs[1].model], [true, id, 'haiku']);
  });
  test('words for a session nobody knows are refused', async () => {
    const w = world();
    assert.match((await w.send('follow_up', { session: rowId(randomUUID()), prompt: 'x' })).detail, /no such session/);
  });
  test('claude dying by itself is reported and its row says it is not running', async () => {
    const w = world();
    const { id } = await w.open();
    await w.procs[0].on.exit('exit 1');
    assert.match(w.errors[0], /middle of a turn/);
    assert.deepEqual(w.rows.at(-1), { session: id, resident: false, working: false });
  });
  test('a quiet session is parked by the loop, a working one never, and the loop beats', async () => {
    const w = world();
    const { id } = await w.open();
    w.t += IDLE_MS * 3;
    await w.host.tick();
    assert.equal(w.host.running.has(id), true);
    await w.procs[0].on.result('done');
    w.t += IDLE_MS + 1;
    await w.host.tick();
    assert.equal(w.host.running.size, 0);
    assert.deepEqual(w.beats, [[1, 20, w.login], [0, 20, w.login]]);
  });
  test('after a restart a cut-off turn carries on and is reported; an idle session is parked', async () => {
    const [busy, idle, parked] = [randomUUID(), randomUUID(), randomUUID()];
    const w = world({ sessions: [{ session: busy, resident: true, working: true, model: 'opus' },
      { session: idle, resident: true, working: false }, { session: parked, resident: false, working: false }] });
    await w.host.recover();
    assert.deepEqual(w.procs.map((p) => [p.session, p.resume]), [[busy, true]]);
    assert.match(w.procs[0].sent[0].text, /restarted mid-turn/);
    assert.equal(w.errors.length, 1);
    assert.deepEqual(w.rows, [{ session: idle, resident: false, working: false }]);
  });
});
