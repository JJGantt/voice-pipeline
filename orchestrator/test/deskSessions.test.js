// The Mac's reconcile tick, run over an in-memory database and process list: which sessions it closes, what
// their rows end as, and what it asks another machine to do. Nothing here reaches a real session.
import { PROJECTS } from './tmpProjects.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const { tick, beginHandover, beginLaunch, endLaunch, onTurnEnd } = await import('../src/deskSessions.js');
const { reapIdle } = await import('../src/idle.js');

const ago = (s) => new Date(Date.now() - s * 1000).toISOString();
const at = (iso) => Date.parse(iso);
let errors;
beforeEach((t) => {
  errors = [];
  t.mock.method(console, 'error', (...a) => errors.push(a.join(' ')));
  t.mock.method(console, 'warn', () => {});
  t.mock.method(console, 'log', () => {});
});

/** A transcript whose turns are [prompt time, reply time or null], newest last. */
function transcript(id, turns) {
  const file = path.join(PROJECTS, `${id}.jsonl`);
  const recs = turns.flatMap(([asked, replied]) => [
    { type: 'user', timestamp: asked, promptSource: 'typed', message: { role: 'user', content: 'do the thing' } },
    ...(replied ? [{ type: 'assistant', timestamp: replied,
                     message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: `done at ${replied}` }] } }] : []),
  ]);
  fs.writeFileSync(file, recs.map((r) => JSON.stringify(r) + '\n').join(''));
  return file;
}

let nextPid = 50000;
/** One session: its row, its process and its transcript, idle since `replied` seconds ago. */
function session({ started = 3600, asked = 120, replied = 60, busy = false, row = {}, proc = {} } = {}) {
  const claudeId = randomUUID();
  const pid = nextPid++;
  const id = `mac-${claudeId.slice(0, 8)}`;
  const tty = `/dev/ttys${pid}`;
  const file = transcript(claudeId, [[ago(asked), replied == null ? null : ago(replied)]]);
  return {
    file,
    row: { id, worker: 'desk', status: 'resident', agent: 'claude', origin: 'dispatched', pid, tty, repo: 'root', label: 'a job',
           started: ago(started), active_at: ago(replied ?? asked), last_seen: ago(1), claude_session_id: claudeId, transcript_path: file,
           mirror_offset: fs.statSync(file).size, working: busy, close_after_turn: null, move_after_turn: null, ...row },
    proc: { pid, tty, startedAt: at(ago(started)), claudeId, transcriptPath: file, repo: 'root', busy, statusAt: ago(asked),
            waiting: null, shell: false, ...proc },
  };
}

/** A Mac with these rows and processes. `seen` is what the tick did to the world. */
function mac({ rows = [], procs = [], elsewhere = [], startup = false, ...over } = {}) {
  const db = new Map(rows.map((r) => [r.id, structuredClone(r)]));
  const live = new Map(procs.map((p) => [p.pid, p]));
  const seen = { closed: [], commands: [], reaped: [], watched: [], uncarried: [], mirrored: [], mirrorReset: [], reported: [], hooks: [] };
  const patch = (id, p) => { if (db.has(id)) Object.assign(db.get(id), structuredClone(p)); };
  const read = (f) => [...db.values()].filter(f).map((r) => structuredClone(r));
  const io = {
    deskSession: async (id) => read((r) => r.id === id)[0] || null,
    deskSessionsFor: async (w, s) => read((r) => r.worker === w && r.status === s),
    deskRowsOf: async (w, c, id) => read((r) => r.worker === w && (r.claude_session_id === c || r.id === id)),
    patchDeskSession: async (id, p) => patch(id, p),
    patchDeskSessionIf: async (id, s, p) => { if (db.get(id)?.status !== s) return []; patch(id, p); return read((r) => r.id === id); },
    upsertDeskSession: async (r) => { db.set(r.id, { ...db.get(r.id), ...r }); },
    residentElsewhere: async () => elsewhere,
    insertCommand: async (kind, payload) => { seen.commands.push({ kind, ...payload }); return randomUUID(); },
    reportUncarried: async (o) => { seen.uncarried.push(o.name); },
    sweepStashedPrompts() {},
    claudeProcesses: async () => ({ live: [...live.values()], starting: [] }),
    liveCodexSessions: () => [],
    sessionOf: (pid) => live.get(pid) || null,
    codexSessionOf: (pid) => live.get(pid) || null,
    backgroundOf: async () => ({ bg_agents: null, bg_shell: false, bg_shells: null }),
    mirrorUp: async (c, file) => { seen.mirrored.push(c); return fs.statSync(file).size; },
    mirrorReset: async (c) => { seen.mirrorReset.push(c); },
    syncSessionWatch: (rs, ...hooks) => { seen.watched = rs.filter((r) => r.status === 'resident').map((r) => r.id); seen.hooks = hooks; },
    reportTurnEnd: (id) => { seen.reported.push(id); },
    relayFirstReply: async () => {},
    reapIdle: async (row) => { seen.reaped.push(row.id); return false; },
    closeHuskForTty: async () => {},
    closeTabForTty: async (tty) => { seen.closed.push(tty); for (const [p, v] of live) if (v.tty === tty) live.delete(p); },
    tickSoon() {},
    run: { startup },
    ...over,
  };
  return { io, db, live, seen, tick: () => tick(io) };
}

const elsewhereRow = (s, started, worker = 'fly-desk') => ({ id: 'hub-x', worker, claude_session_id: s.row.claude_session_id, started });

// ---- what is left alone -----------------------------------------------------

test('a running session stays open and is watched', async () => {
  const s = session();
  const m = mac({ rows: [s.row], procs: [s.proc] });
  await m.tick();
  assert.equal(m.db.get(s.row.id).status, 'resident');
  assert.deepEqual(m.seen.closed, []);
  assert.deepEqual(m.seen.commands, []);
  assert.deepEqual(m.seen.watched, [s.row.id]);
});

test('a session that is in a turn reads as working, from its process', async () => {
  const s = session({ busy: true, replied: null, row: { working: false } });
  const m = mac({ rows: [s.row], procs: [s.proc] });
  await m.tick();
  assert.equal(m.db.get(s.row.id).working, true);
});

test('a database that cannot be read closes nothing and leaves the restart check for the next tick', async () => {
  const s = session();
  const m = mac({ rows: [s.row], procs: [s.proc], startup: true, residentElsewhere: async () => { throw new Error('502'); } });
  await m.tick();
  assert.deepEqual(m.seen.closed, []);
  assert.equal(m.io.run.startup, true);
});

test('a session whose process is still coming up is not ended', async () => {
  const s = session({ started: 200, row: { pid: null, claude_session_id: null, transcript_path: null } });
  const m = mac({ rows: [s.row], claudeProcesses: async () => ({ live: [], starting: [{ tty: s.row.tty, startedAt: at(s.row.started) }] }) });
  await m.tick();
  assert.equal(m.db.get(s.row.id).status, 'resident');
});

// ---- a process that has exited ----------------------------------------------

test('a session whose process exited is parked when its conversation is known, ended when it never had one', async () => {
  const a = session(), b = session({ row: { claude_session_id: null, transcript_path: null } });
  const m = mac({ rows: [a.row, b.row] });
  await m.tick();
  assert.equal(m.db.get(a.row.id).status, 'evicted');
  assert.equal(m.db.get(b.row.id).status, 'ended');
  assert.deepEqual(m.seen.commands, []);
});

test('a session launched seconds ago whose process is not up yet is not ended', async () => {
  const s = session({ started: 20, asked: 10, replied: 5 });
  const m = mac({ rows: [s.row] });
  await m.tick();
  assert.equal(m.db.get(s.row.id).status, 'resident');
});

test('a pid reused by a process that started long after the row is not its session', async () => {
  const s = session({ started: 3600 });
  const other = session({ started: 10 });
  const m = mac({ rows: [s.row], procs: [{ ...other.proc, pid: s.row.pid }] });
  await m.tick();
  assert.equal(m.db.get(s.row.id).status, 'evicted');
});

test('a session handed to another machine after the tick read its row stays transferred', async () => {
  const s = session();
  const m = mac({ rows: [s.row] });
  m.io.claudeProcesses = async () => { m.db.get(s.row.id).status = 'transferred'; return { live: [], starting: [] }; };
  await m.tick();
  assert.equal(m.db.get(s.row.id).status, 'transferred');
});

// ---- the machine restarted ---------------------------------------------------

test('a session cut off mid-turn by a restart is parked, resumed once, and reported', async () => {
  const s = session({ busy: true, replied: null });
  const m = mac({ rows: [s.row], startup: true });
  await m.tick();
  await m.tick();
  assert.equal(m.db.get(s.row.id).status, 'evicted');
  assert.equal(m.seen.commands.length, 1);
  assert.equal(m.seen.commands[0].kind, 'resume_session');
  assert.equal(m.seen.commands[0].session, s.row.id);
  assert.equal(m.seen.commands[0].target, 'mac');
  assert.ok(m.seen.commands[0].prompt);
  assert.equal(errors.length, 1);
});

test('only a session that was mid-turn, on the first tick, is resumed', async () => {
  const idle = session(), busy = session({ busy: true, replied: null });
  const first = mac({ rows: [idle.row], startup: true });
  await first.tick();
  assert.deepEqual(first.seen.commands, []);
  const later = mac({ rows: [busy.row], startup: false });
  await later.tick();
  assert.equal(later.db.get(busy.row.id).status, 'evicted');
  assert.deepEqual(later.seen.commands, []);
});

test('two rows on one conversation are resumed as one session after a restart', async () => {
  const s = session({ busy: true, replied: null });
  const m = mac({ rows: [s.row, { ...s.row, id: 'mac-second', pid: 1 }], startup: true });
  await m.tick();
  assert.equal(m.seen.commands.length, 1);
});

test('a session another machine took over during the restart is not resumed here', async () => {
  const s = session({ busy: true, replied: null });
  const m = mac({ rows: [s.row], startup: true, elsewhere: [elsewhereRow(s, ago(30))] });
  await m.tick();
  assert.deepEqual(m.seen.commands, []);
});

test('a restart whose first write fails still resumes the session on the next tick', async () => {
  const s = session({ busy: true, replied: null });
  const m = mac({ rows: [s.row], startup: true });
  const write = m.io.patchDeskSessionIf;
  m.io.patchDeskSessionIf = async () => { throw new Error('network'); };
  await m.tick();
  assert.deepEqual(m.seen.commands, [], 'not resumed while its row still says resident');
  m.io.patchDeskSessionIf = write;
  await m.tick();
  assert.equal(m.db.get(s.row.id).status, 'evicted');
  assert.deepEqual(m.seen.commands.map((c) => c.kind), ['resume_session']);
});

// ---- fencing: one writer per conversation ------------------------------------

test('a session another machine took over is closed here, reported once, and not watched or reaped', async () => {
  const s = session({ started: 3600 });
  const m = mac({ rows: [s.row], procs: [s.proc], elsewhere: [elsewhereRow(s, ago(300))] });
  await m.tick();
  assert.deepEqual(m.seen.closed, [s.row.tty]);
  assert.deepEqual(m.seen.uncarried, [s.row.id], 'its unsent words are looked for');
  assert.deepEqual(m.seen.watched, []);
  assert.deepEqual(m.seen.reaped, []);
  assert.equal(errors.length, 1);
});

test('fencing closes the tab the process is really on, though its row names none', async () => {
  const s = session({ row: { tty: null } });
  const m = mac({ rows: [s.row], procs: [s.proc], elsewhere: [elsewhereRow(s, ago(300))] });
  await m.tick();
  assert.deepEqual(m.seen.closed, [s.proc.tty]);
});

test('a session resumed here after another machine had it is the one that stays', async () => {
  const s = session({ started: 60 });
  const m = mac({ rows: [s.row], procs: [s.proc], elsewhere: [elsewhereRow(s, ago(3600))] });
  await m.tick();
  assert.deepEqual(m.seen.closed, []);
  assert.equal(m.db.get(s.row.id).status, 'resident');
});

test('a process left over from before its row was transferred is closed, and its row is not revived', async () => {
  const s = session({ started: 3600, row: { status: 'transferred', ended: ago(300) } });
  const m = mac({ rows: [s.row], procs: [s.proc] });
  await m.tick();
  assert.deepEqual(m.seen.closed, [s.proc.tty]);
  assert.equal(m.db.get(s.row.id).status, 'transferred');
  assert.equal(m.db.size, 1);
});

test('a tab that would not close is tried again on the next tick', async () => {
  const s = session();
  const m = mac({ rows: [s.row], procs: [s.proc], elsewhere: [elsewhereRow(s, ago(300))] });
  const close = m.io.closeTabForTty;
  m.io.closeTabForTty = async () => { throw new Error('osascript'); };
  await m.tick();
  m.io.closeTabForTty = close;
  await m.tick();
  assert.deepEqual(m.seen.closed, [s.row.tty]);
});

test('a session this Mac is handing over itself is left to that transfer', async () => {
  const gone = session({ row: { status: 'transferred', ended: ago(1) } });   // row marked, tab not closed yet
  const taken = session();                                                   // its row read just before the mark
  const m = mac({ rows: [gone.row, taken.row], procs: [gone.proc, taken.proc], elsewhere: [elsewhereRow(taken, ago(1))] });
  beginHandover(gone.row.claude_session_id);
  beginHandover(taken.row.claude_session_id);
  await m.tick();
  assert.deepEqual(m.seen.closed, []);
  assert.deepEqual(m.seen.reaped, []);
  assert.deepEqual(errors, []);
  assert.equal(m.db.get(gone.row.id).status, 'transferred');
});

// ---- adoption ----------------------------------------------------------------

test('a session opened by hand gets a row of its own, marked as the user\'s', async () => {
  const s = session();
  const m = mac({ procs: [s.proc] });
  await m.tick();
  const row = m.db.get(s.row.id);
  assert.equal(row.status, 'resident');
  assert.equal(row.origin, 'adopted');
  assert.equal(row.pid, s.proc.pid);
  assert.equal(row.claude_session_id, s.proc.claudeId);
});

test('a parked conversation resumed by hand revives its latest row and counts as touched', async () => {
  const s = session({ started: 30, row: { status: 'evicted', started: ago(7200), ended: ago(3600), pid: 1, tty: '/dev/ttys1' } });
  const older = { ...s.row, id: 'mac-older', started: ago(90000) };
  const m = mac({ rows: [older, s.row], procs: [s.proc] });
  await m.tick();
  const row = m.db.get(s.row.id);
  assert.equal(row.status, 'resident');
  assert.equal(row.pid, s.proc.pid);
  assert.equal(row.tty, s.proc.tty);
  assert.ok(row.touched_at);
  assert.equal(m.db.get('mac-older').status, 'evicted');
  assert.equal(m.db.size, 2);
});

test('a close or a move asked for before a session died does not take the one resumed by hand', async () => {
  const s = session({ started: 200, row: { status: 'evicted', started: ago(7200), ended: ago(3600),
    close_after_turn: ago(3700), move_after_turn: { to: 'fly', at: ago(3700) } } });
  const m = mac({ rows: [s.row], procs: [s.proc] });
  await m.tick();
  await m.tick();
  assert.deepEqual(m.seen.closed, []);
  assert.deepEqual(m.seen.commands, []);
  assert.equal(m.db.get(s.row.id).status, 'resident');
});

test('nothing is adopted while a launch is in flight, or when one ended after the rows were read', async () => {
  const s = session();
  const m = mac({ procs: [s.proc] });
  beginLaunch();
  try { await m.tick(); } finally { endLaunch(); }
  assert.equal(m.db.size, 0);
  const read = m.io.deskSessionsFor;
  m.io.deskSessionsFor = async (...a) => { const rows = await read(...a); beginLaunch(); endLaunch(); return rows; };
  await m.tick();
  assert.equal(m.db.size, 0);
  m.io.deskSessionsFor = read;
  await m.tick();
  assert.equal(m.db.size, 1);
});

test('an id another conversation already holds is not overwritten', async () => {
  const s = session();
  const holder = { ...s.row, claude_session_id: randomUUID(), status: 'evicted' };
  const m = mac({ rows: [holder], procs: [s.proc] });
  await m.tick();
  assert.equal(m.db.get(holder.id).claude_session_id, holder.claude_session_id);
  assert.equal(m.db.get(`${holder.id}-${s.proc.pid}`).claude_session_id, s.proc.claudeId);
});

test('after /clear the row follows the new conversation, with none of the old one\'s words or mirror', async () => {
  const s = session({ row: { last_reply: 'old words', reply_at: ago(600) } });
  const old = s.row.claude_session_id, fresh = randomUUID();
  const file = transcript(fresh, []);
  const m = mac({ rows: [s.row], procs: [{ ...s.proc, claudeId: fresh, transcriptPath: file }] });
  await m.tick();
  const row = m.db.get(s.row.id);
  assert.equal(row.claude_session_id, fresh);
  assert.equal(row.transcript_path, file);
  assert.equal(row.last_reply, null);
  assert.equal(row.mirror_offset, 0);
  assert.deepEqual(m.seen.mirrorReset, [old]);
});

// ---- what a dropped file event would have lost --------------------------------

test('a finished turn the watcher missed is published, reported and mirrored; inherited history is not news', async () => {
  const s = session({ row: { reply_at: ago(900), mirror_offset: 0, working: true } });
  const resumed = session({ started: 30, asked: 7200, replied: 7100, row: { reply_at: null } });
  const m = mac({ rows: [s.row, resumed.row], procs: [s.proc, resumed.proc] });
  await m.tick();
  const row = m.db.get(s.row.id);
  assert.match(row.last_reply, /^done at/);
  assert.equal(row.working, false);
  assert.equal(row.mirror_offset, fs.statSync(s.file).size);
  assert.deepEqual(m.seen.reported, [s.row.id]);
});

test('work held until a turn ends runs on the tick when the watcher missed the end, and not before it', async () => {
  const s = session({ busy: true, replied: null });
  const m = mac({ rows: [s.row], procs: [s.proc] });
  let ran = 0;
  onTurnEnd(s.row.id, () => { ran++; });
  await m.tick();
  await new Promise(setImmediate);
  assert.equal(ran, 0);
  transcript(s.row.claude_session_id, [[ago(120), ago(1)]]);
  s.proc.busy = false;
  await m.tick();
  await m.tick();
  await new Promise(setImmediate);
  assert.equal(ran, 1);
});

test('a long turn that has only just ended is not idle, though the row still says when it began', async () => {
  const s = session({ started: 9000, asked: 7200, replied: 2, row: { active_at: ago(7200) } });
  const m = mac({ rows: [s.row], procs: [s.proc] });
  m.io.reapIdle = (row, proc, bytes) => reapIdle(row, proc, bytes, { ...m.io, ps: async () => `1 0 tmux -u\n${proc.pid} 1 claude` });
  await m.tick();
  assert.deepEqual(m.seen.closed, []);
  assert.equal(m.db.get(s.row.id).status, 'resident');
});

// ---- a session that asked to close itself -------------------------------------

test('a session that asked to close is closed after its reply, mirrored first', async () => {
  const s = session({ replied: 5, row: { close_after_turn: ago(20) } });
  const m = mac({ rows: [s.row], procs: [s.proc] });
  const order = [];
  const up = m.io.mirrorUp, close = m.io.closeTabForTty;
  m.io.mirrorUp = async (...a) => { order.push('mirror'); return up(...a); };
  m.io.closeTabForTty = async (...a) => { order.push('close'); return close(...a); };
  await m.tick();
  assert.deepEqual(order, ['mirror', 'close']);
  assert.equal(m.db.get(s.row.id).status, 'evicted');
  assert.equal(m.db.get(s.row.id).close_after_turn, null);
  assert.deepEqual(m.seen.reaped, []);
});

test('it is not closed before the turn it asked in has replied', async () => {
  const s = session({ asked: 60, replied: 40, row: { close_after_turn: ago(20) } });
  const m = mac({ rows: [s.row], procs: [s.proc] });
  await m.tick();
  assert.deepEqual(m.seen.closed, []);
  assert.equal(m.db.get(s.row.id).status, 'resident');
});

for (const [what, state] of [['started another turn', { busy: true }], ['is stopped on a dialog', { busy: null, waiting: 'permission prompt' }],
                             ['still has a background agent running', { busy: false, agentsOnly: true }]]) {
  test(`a session that asked to close or move and since ${what} is left alone`, async () => {
    const a = session({ replied: 5, row: { close_after_turn: ago(20) } });
    const b = session({ replied: 5, row: { move_after_turn: { to: 'fly', at: ago(20) } } });
    const m = mac({ rows: [a.row, b.row], procs: [a.proc, b.proc] });
    m.io.sessionOf = (pid) => ({ ...m.live.get(pid), ...state });
    await m.tick();
    assert.deepEqual(m.seen.closed, []);
    assert.deepEqual(m.seen.commands, []);
    assert.ok(m.db.get(a.row.id).close_after_turn && m.db.get(b.row.id).move_after_turn, 'both still asked for');
  });
}

test('a message that starts a turn while the mirror goes up stops the close', async () => {
  const s = session({ replied: 5, row: { close_after_turn: ago(20) } });
  const m = mac({ rows: [s.row], procs: [s.proc] });
  m.io.mirrorUp = async (c, f) => { m.live.set(s.proc.pid, { ...s.proc, busy: true }); return fs.statSync(f).size; };
  await m.tick();
  assert.deepEqual(m.seen.closed, []);
  assert.equal(m.db.get(s.row.id).status, 'resident');
});

test('the watcher and the tick together close a session once', async () => {
  const s = session({ replied: 5 });
  const m = mac({ rows: [s.row], procs: [s.proc] });
  await m.tick();
  m.db.get(s.row.id).close_after_turn = ago(20);
  m.io.mirrorUp = async (c, f) => { await new Promise((r) => setTimeout(r, 30)); return fs.statSync(f).size; };   // both arrive meanwhile
  await Promise.all([m.seen.hooks[2](s.row.id, { replyAt: ago(5) }), m.tick()]);
  assert.deepEqual(m.seen.closed, [s.row.tty]);
});

// ---- a session that asked to move itself --------------------------------------

test('a session that asked to move is handed over once, after its reply, and not reaped meanwhile', async () => {
  const s = session({ replied: 5, row: { move_after_turn: { to: 'fly', at: ago(20) } } });
  const m = mac({ rows: [s.row], procs: [s.proc] });
  await m.tick();
  assert.deepEqual(m.seen.commands, [{ kind: 'transfer_session', target: 'mac', session: s.row.id, to: 'fly', self: true }]);
  assert.deepEqual(m.seen.closed, []);
  assert.deepEqual(m.seen.reaped, []);
  await m.tick();
  assert.equal(m.seen.commands.length, 1);
});

test('it is not moved before the turn it asked in has replied', async () => {
  const s = session({ asked: 60, replied: 40, row: { move_after_turn: { to: 'pi', at: ago(20) } } });
  const m = mac({ rows: [s.row], procs: [s.proc] });
  await m.tick();
  assert.deepEqual(m.seen.commands, []);
  assert.ok(m.db.get(s.row.id).move_after_turn);
});

test('a move that could not be queued is reported and queued by the next tick', async () => {
  const s = session({ replied: 5, row: { move_after_turn: { to: 'fly', at: ago(20) } } });
  const m = mac({ rows: [s.row], procs: [s.proc] });
  const insert = m.io.insertCommand;
  m.io.insertCommand = async () => { throw new Error('network'); };
  await m.tick();
  assert.equal(errors.length, 1);
  m.io.insertCommand = insert;
  await m.tick();
  assert.deepEqual(m.seen.commands.map((c) => c.to), ['fly']);
});

test('a move whose stamp could not be cleared is not queued twice', async () => {
  const s = session({ replied: 5, row: { move_after_turn: { to: 'fly', at: ago(20) } } });
  const m = mac({ rows: [s.row], procs: [s.proc] });
  const patch = m.io.patchDeskSession;
  m.io.patchDeskSession = async (id, p) => { if ('move_after_turn' in p) throw new Error('network'); return patch(id, p); };
  await m.tick();
  m.io.patchDeskSession = patch;
  await m.tick();
  assert.equal(m.seen.commands.length, 1);
  assert.equal(m.db.get(s.row.id).move_after_turn, null);
});

// ---- the mirror ----------------------------------------------------------------

test('only this Mac\'s resident row uploads what a session writes', async () => {
  const s = session();
  const m = mac({ rows: [s.row], procs: [s.proc] });
  await m.tick();
  const append = m.seen.hooks[3];
  m.db.get(s.row.id).status = 'transferred';
  await append(s.row.id, s.file);
  assert.deepEqual(m.seen.mirrored, []);
  m.db.get(s.row.id).status = 'resident';
  await append(s.row.id, s.file);
  assert.deepEqual(m.seen.mirrored, [s.row.claude_session_id]);
});

test('a session whose process vanished under background work it was waiting on is reported', async () => {
  const s = session({ row: { bg_shell: true, bg_shells: ['Run the build'], label: 'Build it' } });
  const m = mac({ rows: [s.row] });
  await m.tick();
  assert.equal(m.db.get(s.row.id).status, 'evicted');
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /will not reach the session[^]*Build it .*Run the build/);
});
