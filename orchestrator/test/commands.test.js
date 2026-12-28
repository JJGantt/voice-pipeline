import './tmpProjects.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const { _test: q, withIo } = await import('../src/commands.js');

const quiet = (t) => ['error', 'warn', 'log'].forEach((m) => t.mock.method(console, m, () => {}));
const errors = () => console.error.mock.calls.map((c) => c.arguments.join(' '));

/** The Mac with everything outside it faked: `rows` is desk_sessions, `log` every effect in order. */
function mac(t, { rows = [], commands = [], over = {} } = {}) {
  quiet(t);
  const log = [];
  const find = (id) => rows.find((r) => r.id === id) || null;
  const w = { rows, log, find, commands, finished: {}, sent: [], dead: [],
    did: (what) => log.filter((l) => l[0] === what) };
  const file = path.join(process.env.CLAUDE_PROJECTS_DIR, `${crypto.randomUUID()}.jsonl`);
  fs.writeFileSync(file, '');
  w.io = {
    refuseUnsigned: async () => false,
    pendingCommands: async () => commands.filter((c) => c.status === 'pending'),
    abandonedClaims: async () => commands.filter((c) => c.status === 'running'),
    claimCommand: async (id) => { const c = commands.find((x) => x.id === id); if (c.status !== 'pending') return null; c.status = 'running'; return c; },
    finishCommand: async (id, status, detail) => { w.finished[id] = { status, detail }; const c = commands.find((x) => x.id === id); if (c) c.status = status; },
    deadLetterCommand: async (cmd, why) => { w.dead.push([cmd.id, why]); },
    insertCommand: async (kind, payload) => { w.sent.push({ kind, payload }); log.push(['insert', kind]); return `new-${w.sent.length}`; },
    deskSession: async (id) => (find(id) ? { ...find(id) } : null),
    deskSessionsFor: async (worker, status) => rows.filter((r) => r.worker === worker && r.status === status).map((r) => ({ ...r })),
    residentElsewhere: async (worker) => rows.filter((r) => r.worker !== worker && r.status === 'resident').map((r) => ({ ...r })),
    deskSessionForCommand: async (id) => rows.find((r) => r.command_id === id) || null,
    patchDeskSession: async (id, p) => { Object.assign(find(id), p); },
    patchDeskSessionIf: async (id, status, p) => { const r = find(id); if (r?.status !== status) return []; Object.assign(r, p); log.push(['mark', id, p.status]); return [r]; },
    upsertDeskSession: async (r) => { rows.push(r); },
    workerPresence: async () => null,
    wakeFly: async () => { log.push(['wake']); },
    sessionFor: (r) => (r?.pid ? { busy: false } : null),
    rowProcessGone: () => false,
    beginHandover: () => () => {},
    watchLaunched: () => {},
    isKnownRepo: () => true, ensureTrusted: () => 'ok', syncCheckout: async () => {},
    openFreshTab: async (cwd, repo, prompt, id, resumeId) => { log.push(['launch', resumeId, prompt]); return `tmux\t/dev/${id}`; },
    closeTabForTty: async (tty) => { log.push(['close', tty]); return true; },
    sendToTty: async (tty, text) => { log.push(['type', tty, text]); return text; },
    tmuxNameForTty: async () => 'mac-x',
    focusTty: async () => 'shown',
    awaitSessionOn: async () => ({ pid: 1, claudeId: 'c-new', transcriptPath: file }),
    awaitSubmitted: async () => true, awaitLaunched: async () => true, noteRemoteInput: async () => {}, transcriptSize: () => 0,
    mirrorUp: async () => { log.push(['mirror']); return 100; },
    mirrorDown: async () => file, mirrorHas: async () => true,
    recoverUndelivered: async ({ cmd, prompt }) => ({ prompt, msg: cmd.id, carried: [] }),
    confirmCarried: async () => {},
    codexReady: () => true,
    ...over,
  };
  t.after(withIo(w.io));
  return w;
}
const session = (o = {}) => ({ id: 'mac-1', worker: 'desk', status: 'resident', repo: 'root', pid: 11, tty: '/dev/t1',
  claude_session_id: 'c-1', transcript_path: '/t/c-1.jsonl', mirror_offset: 0, origin: 'dispatched', ...o });
let n = 0;
const command = (kind, payload = {}, o = {}) => ({ id: `cmd-${n += 1}-aaaa`, kind, payload, status: 'pending', created: new Date().toISOString(), ...o });
const late = { created: new Date(Date.now() - 10 * 60e3).toISOString() };

test('a command that ran is recorded done when the first writes fail', async (t) => {
  let tries = 0;
  const w = mac(t);
  const save = w.io.finishCommand;
  withIo({ ...w.io, finishCommand: async (...a) => { tries += 1; if (tries < 3) throw new Error('503'); return save(...a); } });
  const cmd = command('end_session');
  assert.equal(await q.recordDone(cmd, 'ran', { pauseMs: 1 }), true);
  assert.deepEqual(w.finished[cmd.id], { status: 'done', detail: 'ran' });
});

test('a command that ran but could not be recorded is finished by the sweep, not sent to Fly', async (t) => {
  const cmd = command('open_session', { path: '~', prompt: 'go' }, { status: 'running' });
  const w = mac(t, { commands: [cmd] });
  withIo({ ...w.io, finishCommand: async () => { throw new Error('503'); } });
  assert.equal(await q.recordDone(cmd, 'opened', { tries: 1 }), false);
  withIo(w.io);
  await q.sweep();
  assert.deepEqual(w.finished[cmd.id], { status: 'done', detail: 'opened' });
  assert.equal(w.sent.length, 0);
});

test('a claimed command whose session exists is finished as done; one that never ran goes to Fly', async (t) => {
  const ran = command('open_session', { path: '~', name: 'root', prompt: 'a' }, { status: 'running' });
  const lost = command('open_session', { path: '~', name: 'root', prompt: 'b' }, { status: 'running' });
  const w = mac(t, { rows: [session({ command_id: ran.id })], commands: [ran, lost] });
  await q.sweep();
  assert.equal(w.finished[ran.id].status, 'done');
  assert.deepEqual(w.sent.map((s) => [s.kind, s.payload.target, s.payload.prompt]), [['open_session', 'fly', 'b']]);
  assert.match(w.finished[lost.id].detail, /^handed to Fly as new-1/);
});

test('a failed command keeps its words in a dead letter; a failed stop does not', async (t) => {
  const w = mac(t);
  const f = command('follow_up', { session: 'gone', prompt: 'words' }), s = command('interrupt_session', { session: 'gone' });
  await q.execute(f); await q.execute(s);
  assert.equal(w.finished[f.id].status, 'error');
  assert.equal(w.finished[s.id].status, 'error');
  assert.deepEqual(w.dead.map((d) => d[0]), [f.id]);
  assert.equal(errors().length, 2);
});

test('a project this Mac does not have goes to the next machine, not to a dead letter', async (t) => {
  const w = mac(t, { over: { isKnownRepo: () => false } });
  const c = command('open_session', { path: '/Users/x/repos/thing', name: 'thing', prompt: 'p' });
  await q.execute(c);
  assert.deepEqual([w.sent[0].payload.target, w.sent[0].payload.name], ['fly', 'thing']);
  assert.equal(w.dead.length, 0);
  assert.equal(w.finished[c.id].status, 'done');
});

test('drain: another machine\'s row is left alone, a late launch goes to Fly, a late stop is dropped', async (t) => {
  const pi = command('open_session', { target: 'pi' }), old = command('open_session', { path: '~', name: 'root', prompt: 'p' }, late);
  const stop = command('interrupt_session', { session: 'mac-1' }, late);
  const w = mac(t, { rows: [session()], commands: [pi, old, stop] });
  await q.drain();
  assert.equal(pi.status, 'pending');
  assert.equal(w.sent[0].payload.target, 'fly');
  assert.equal(w.finished[stop.id].status, 'expired');
  assert.equal(w.did('launch').length, 0);
});

test('drain: a late follow-up for a session open here is delivered here', async (t) => {
  const c = command('follow_up', { session: 'mac-1', prompt: 'hello' }, late);
  const w = mac(t, { rows: [session()], commands: [c] });
  await q.drain();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(w.did('type'), [['type', '/dev/t1', 'hello']]);
  assert.equal(w.finished[c.id].status, 'done');
  assert.equal(w.sent.length, 0);
});

test('two follow-ups to one session keep their order while the first is held on a dialog', async (t) => {
  const a = command('follow_up', { session: 'mac-1', prompt: 'first' }), b = command('follow_up', { session: 'mac-1', prompt: 'second' });
  let calls = 0;
  const w = mac(t, { rows: [session()], commands: [a, b], over: {
    sessionFor: () => ((calls += 1) === 1 ? { waiting: 'dialog' } : { busy: false }),
    awaitNotWaiting: () => new Promise((r) => setTimeout(() => r({ busy: false }), 30)) } });
  await q.drain();
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(w.did('type').map((x) => x[2]), ['first', 'second']);
});

test('ending a session parks it once it is closed, and one that will not close stays resident', async (t) => {
  const w = mac(t, { rows: [session(), session({ id: 'mac-2', tty: '/dev/stuck' })],
    over: { closeTabForTty: async (tty) => { if (tty === '/dev/stuck') throw new Error('process 9 is still running'); } } });
  await q.execute(command('end_session', { session: 'mac-1' }));
  const stuck = command('end_session', { session: 'mac-2' });
  await q.execute(stuck);
  assert.equal(w.find('mac-1').status, 'evicted');
  assert.equal(w.find('mac-1').mirror_offset, 100);
  assert.equal(w.find('mac-2').status, 'resident');
  assert.equal(w.finished[stuck.id].status, 'error');
});

test('a session taken over by another machine while it is being ended is not marked parked here', async (t) => {
  const w = mac(t, { rows: [session()], over: { closeTabForTty: async () => { w.find('mac-1').status = 'transferred'; } } });
  await q.execute(command('end_session', { session: 'mac-1' }));
  assert.equal(w.find('mac-1').status, 'transferred');
});

test('moving onto the screen resumes only after the old process closed', async (t) => {
  const w = mac(t, { rows: [session()] });
  await q.run(command('show_session', { session: 'mac-1' }));
  assert.deepEqual(w.log.map((l) => l[0]).filter((x) => ['close', 'mark', 'launch'].includes(x)), ['close', 'mark', 'launch']);
});

test('moving onto the screen does not resume a session that moved away while it closed', async (t) => {
  const w = mac(t, { rows: [session()], over: { closeTabForTty: async () => { w.find('mac-1').status = 'transferred'; } } });
  await assert.rejects(q.run(command('show_session', { session: 'mac-1' })), /moved to another machine/);
  assert.equal(w.did('launch').length, 0);
});

test('a session asked onto the screen mid-turn is not cut off', async (t) => {
  const w = mac(t, { rows: [session({ working: true })] });
  assert.match(await q.run(command('show_session', { session: 'mac-1' })), /moves onto the screen when the turn ends/);
  assert.equal(w.did('close').length, 0);
});

test('a transfer closes, mirrors, then asks the destination; a second one is refused', async (t) => {
  const w = mac(t, { rows: [session()] });
  await q.run(command('transfer_session', { session: 'mac-1', to: 'pi' }));
  assert.deepEqual(w.log.map((l) => l[0]), ['mark', 'close', 'mirror', 'insert']);
  assert.equal(w.sent[0].payload.target, 'pi');
  await assert.rejects(q.run(command('transfer_session', { session: 'mac-1', to: 'pi' })), /not handed over again/);
  assert.equal(w.sent.length, 1);
});

test('a transfer whose process will not close asks nobody to resume it', async (t) => {
  const w = mac(t, { rows: [session()], over: { closeTabForTty: async () => { throw new Error('still running'); } } });
  await assert.rejects(q.run(command('transfer_session', { session: 'mac-1', to: 'pi' })), /still running/);
  assert.equal(w.sent.length, 0);
  assert.equal(w.find('mac-1').status, 'evicted');
});

test('Fly not waking leaves a session asked to move there running here', async (t) => {
  const w = mac(t, { rows: [session()], over: { wakeFly: async () => { throw new Error('502'); } } });
  await assert.rejects(q.run(command('transfer_session', { session: 'mac-1', to: 'fly' })), /502/);
  assert.equal(w.find('mac-1').status, 'resident');
  assert.equal(w.did('close').length, 0);
});

test('resuming a conversation already running delivers to it rather than starting a second process', async (t) => {
  const w = mac(t, { rows: [session(), session({ id: 'mac-old', status: 'evicted' })] });
  await q.run(command('resume_session', { session: 'mac-old', prompt: 'more' }));
  await q.run(command('resume_mirrored', { claude_session_id: 'c-1', repo: 'root', prompt: 'again' }));
  assert.deepEqual(w.did('type').map((x) => x[2]), ['more', 'again']);
  assert.equal(w.did('launch').length, 0);
});

test('a mirrored resume marks a copy left resident elsewhere as moved', async (t) => {
  const w = mac(t, { rows: [session({ id: 'hub-1', worker: 'pi-desk' })] });
  await q.run(command('resume_mirrored', { claude_session_id: 'c-1', repo: 'root', from: 'pi' }));
  assert.equal(w.find('hub-1').status, 'transferred');
  assert.equal(w.did('launch').length, 1);
});

test('a mirrored resume that never launched gives the other copy back', async (t) => {
  const w = mac(t, { rows: [session({ id: 'hub-1', worker: 'pi-desk' })], over: { openFreshTab: async () => { throw new Error('no tmux'); } } });
  await assert.rejects(q.run(command('resume_mirrored', { claude_session_id: 'c-1', repo: 'root' })), /no tmux/);
  assert.equal(w.find('hub-1').status, 'resident');
});

test('an evacuation takes each session once and says which could not move', async (t) => {
  const pi = (o) => session({ worker: 'pi-desk', ...o });
  const w = mac(t, { rows: [pi({ id: 'a', claude_session_id: 'ca', working: true }), pi({ id: 'b', claude_session_id: 'cb', agent: 'codex' }),
    pi({ id: 'c', claude_session_id: 'cc' })], over: { mirrorHas: async (id) => id !== 'cc' } });
  const said = await q.run(command('evacuate', { machine: 'pi' }));
  assert.equal(w.find('a').status, 'transferred');
  assert.deepEqual([w.find('b').status, w.find('c').status], ['resident', 'resident']);
  assert.equal(w.did('launch').length, 1);
  assert.match(w.did('launch')[0][2], /stopped responding/);   // it was mid-turn, so its turn is restarted
  assert.match(said, /evacuated 1 .*b \(a Codex session\), c \(nothing mirrored\)/);
});

test('the sweep leaves a follow-up still waiting on a dialog here alone', async (t) => {
  const c = command('follow_up', { session: 'mac-1', prompt: 'held' });
  let clear;
  const w = mac(t, { rows: [session()], commands: [c], over: { sessionFor: () => ({ waiting: 'dialog' }),
    awaitNotWaiting: () => new Promise((r) => { clear = () => r({ busy: false }); }) } });
  await q.drain();
  await new Promise((r) => setTimeout(r, 10));
  await q.sweep();
  assert.equal(w.sent.length, 0);
  clear();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(w.did('type').length, 1);
});

test('the sweep finishes a command that ran as done though its signature is by now too old', async (t) => {
  const ran = command('open_session', { path: '~' }, { status: 'running' });
  const w = mac(t, { rows: [session({ command_id: ran.id })], commands: [ran], over: { refuseUnsigned: async () => true } });
  await q.sweep();
  assert.equal(w.finished[ran.id].status, 'done');
});

test('evacuating the Pi: a session whose project the Mac lacks goes to Fly, not back to the Pi', async (t) => {
  const w = mac(t, { rows: [session({ id: 'a', worker: 'pi-desk', repo: 'pi-only' })],
    over: { isKnownRepo: () => false, workerPresence: async () => ({ last_seen: new Date().toISOString(), info: {} }) } });
  await q.run(command('evacuate', { machine: 'pi' }));
  assert.equal(w.find('a').status, 'transferred');
  assert.deepEqual(w.sent.map((s) => [s.kind, s.payload.target]), [['resume_mirrored', 'fly']]);
});

const background = { bg_shell: true, bg_shells: ['Run the build'] };
const lostReports = () => errors().filter((e) => /will not reach the session/.test(e));

test('an evacuation reports, once, the idle sessions that were waiting on background work', async (t) => {
  const pi = (id, o) => session({ id, worker: 'pi-desk', claude_session_id: `c-${id}`, ...background, ...o });
  mac(t, { rows: [pi('a'), pi('b'), pi('c', { working: true }), pi('d', { bg_shell: false, bg_shells: null })] });
  await q.run(command('evacuate', { machine: 'pi' }));
  assert.equal(lostReports().length, 1);
  assert.deepEqual(lostReports()[0].match(/\((\w)\): Run the build/g).length, 2);
});

test('a transfer reports lost background work, but not for a session that moved itself', async (t) => {
  mac(t, { rows: [session(background), session({ id: 'mac-2', claude_session_id: 'c-2', ...background })] });
  await q.run(command('transfer_session', { session: 'mac-2', to: 'pi', self: true }));
  assert.equal(lostReports().length, 0);
  await q.run(command('transfer_session', { session: 'mac-1', to: 'pi' }));
  assert.equal(lostReports().length, 1);
});
