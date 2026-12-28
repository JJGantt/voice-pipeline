import './tmpProjects.js';   // first: keeps anything written out of the real ~/.claude/projects
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PROJECTS } from './tmpProjects.js';
import { recoverUndelivered, confirmCarried, reportUncarried, transcriptEnd, promptsIn } from '../src/undelivered.js';
import { mirroredPayload } from '../src/route.js';
import { resolvePrompt } from '../src/transcripts.js';

const CONV = 'bb77a2a9-0000-4000-8000-000000000000';
const T0 = Date.parse('2026-12-27T17:53:35Z');
const at = (s) => new Date(T0 + s * 1000).toISOString();
const user = (s, content) => ({ type: 'user', timestamp: at(s), message: { role: 'user', content } });
const reply = (s, text) => ({ type: 'assistant', timestamp: at(s), message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
const HISTORY = [user(-4000, 'build the widget'), reply(-3600, 'Built it.')];
const LOST = 'Can you bring it up on the Mac again? It is not up right now.';

let n = 0;
function transcript(recs) {
  const f = path.join(PROJECTS, `t${n++}.jsonl`);
  fs.writeFileSync(f, recs.map((r) => `${JSON.stringify(r)}\n`).join(''));
  return f;
}
const command = (o = {}) => ({ id: 'c1', kind: 'resume_session', status: 'done', claimed_by: 'pi-desk', created: at(0),
  detail: 'tmux hub-a', ...o, payload: { session: 'hub-a', prompt: LOST, msg: 'm1', ...o.payload } });

/** Supabase, as far as these reads and writes go: the time and status filters are applied like PostgREST. */
function db(commands, { beat = 0, rows = [{ id: 'hub-a', command_id: null }] } = {}) {
  return async (p, init) => {
    const q = decodeURIComponent(p);
    if (init?.method === 'PATCH') {
      const c = commands.find((x) => q.includes(`id=eq.${x.id}`));
      if (!c || (q.includes('status=eq.running') && c.status !== 'running')) return [];
      Object.assign(c, JSON.parse(init.body));
      return [c];
    }
    if (q.startsWith('desk_sessions?')) return rows;
    if (q.startsWith('worker_presence?')) return [{ last_seen: new Date(Date.now() - beat).toISOString() }];
    const id = q.match(/\?id=eq\.([^&]+)/)?.[1];
    if (id) return commands.filter((c) => c.id === id);
    const since = Date.parse(q.match(/created=gte\.([^&]+)/)[1]);
    return commands.filter((c) => Date.parse(c.created) >= since);
  };
}
function logger() {
  const errors = [], warns = [];
  return { errors, warns, log() {}, error: (m) => errors.push(m), warn: (m) => warns.push(m) };
}
async function recover(recs, commands, { payload = {}, prompt = null, log = logger(), ...o } = {}) {
  const cmd = { id: 'move', kind: 'resume_mirrored',
    payload: { claude_session_id: CONV, from: 'pi', evacuated: true, ...(prompt ? { prompt } : {}), ...payload } };
  const r = await recoverUndelivered({ sb: o.sb || db(commands, o), cmd, file: transcript(recs), prompt, here: 'the Mac', label: 't', log,
    fetchPictures: async (p, pl) => (pl.attachments ? `[Jared attached a picture: /x/${pl.attachments[0]} — read it now.] ${p || ''}`.trim() : p) });
  return { ...r, log, shown: r.prompt && resolvePrompt(r.prompt).prompt };
}

test('a message the lost machine accepted and never uploaded rides the resume, with its own id', async () => {
  const r = await recover(HISTORY, [command()]);
  assert.equal(r.shown, LOST);              // his words are all that shows
  assert.match(r.prompt, /12:53\sPM/);      // the session is told when, and that work may have begun
  assert.equal(r.msg, 'm1');
  assert.deepEqual(r.carried.map((c) => c.id), ['c1']);
});

test('a message already in the mirror is not sent again, however it is recorded', async () => {
  const ways = [
    [user(3, LOST)],
    [user(3, `<pasted_content id="1">\n${LOST}\n</pasted_content id="1">`)],
    [user(3, `NOTE: this checkout could not be fast-forwarded.\n\n${LOST}`)],
    [{ type: 'attachment', timestamp: at(3), attachment: { type: 'queued_command', commandMode: 'prompt', prompt: LOST } }],
  ];
  for (const w of ways) {
    const r = await recover([...HISTORY, ...w], [command()]);
    assert.equal(r.prompt, null);
    assert.deepEqual(r.carried, []);
  }
});

test('a message recorded only as queued behind a running turn is sent again', async () => {
  const r = await recover([...HISTORY, user(-2000, 'a long job'),
    { type: 'queue-operation', operation: 'enqueue', timestamp: at(2), content: LOST },
    reply(1500, 'still going')], [command()]);   // the turn ran far past the usual window
  assert.equal(r.shown, LOST);
});

test('a short message is not mistaken for a longer one that contains it, nor for an earlier copy', async () => {
  const yes = command({ payload: { prompt: 'yes' } });
  assert.equal((await recover([...HISTORY, user(2, 'yes and also fix the other one')], [yes])).shown, 'yes');
  assert.equal((await recover([...HISTORY, user(-300, 'yes')], [yes])).shown, 'yes');
  assert.equal((await recover([...HISTORY, user(2, 'yes')], [yes])).prompt, null);
});

test('a second move does not send again what the first one carried', async () => {
  const cmds = [command({ payload: { prompt: 'yes' } }), command({ id: 'c2', created: at(4), payload: { prompt: 'and ship it', msg: 'm2' } })];
  const first = await recover(HISTORY, cmds);
  assert.equal(first.shown, 'yes\n\nand ship it');
  assert.equal(first.msg, 'm2');
  assert.equal((await recover([...HISTORY, user(80, first.prompt)], cmds)).prompt, null);
  assert.equal((await recover(HISTORY, cmds)).shown, 'yes\n\nand ship it');   // lost again: sent again
});

test('commands that are not lost messages for this conversation are left alone', async () => {
  for (const c of [
    command({ status: 'error', detail: 'refused' }),
    command({ detail: 'handed to Fly as x — no room' }),
    command({ payload: { session: 'hub-other' } }),
    command({ payload: { prompt: '' } }),
    command({ kind: 'end_session' }),
    command({ created: at(-7200) }),         // before the mirror's last record by hours: it was delivered then
    command({ kind: 'open_session' }),       // a launch that is not one of this conversation's rows
  ]) assert.equal((await recover(HISTORY, [c])).prompt, null, JSON.stringify(c));
});

test('the words this resume already carries are not sent twice, and lost ones go before them', async () => {
  const same = await recover(HISTORY, [command({ status: 'running' })], { prompt: LOST, payload: { msg: 'm1' } });
  assert.equal(same.prompt, LOST);
  const later = await recover(HISTORY, [command()], { prompt: 'and hurry', payload: { msg: 'm9' } });
  assert.equal(later.shown, `${LOST}\n\nand hurry`);
  assert.equal(later.msg, 'm9');
});

test('a command the machine claimed and never finished is taken over only when that machine is silent', async () => {
  const live = [command({ status: 'running', detail: null })];
  assert.equal((await recover(HISTORY, live, { payload: { evacuated: false } })).prompt, null);
  assert.equal(live[0].status, 'running');
  const stale = [command({ status: 'running', detail: null })];
  assert.equal((await recover(HISTORY, stale, { payload: { evacuated: false }, beat: 90_000 })).shown, LOST);
  assert.equal(stale[0].status, 'done');     // so that machine's own sweep does not send it a second time
});

test('a restart marker is told to the session, not shown as a message; a lost one still restarts the turn', async () => {
  const marker = '[Your machine (pi) stopped responding mid-session and this conversation was moved.]';
  const both = await recover(HISTORY, [command()], { prompt: marker });
  assert.equal(both.shown, LOST);
  assert.ok(both.prompt.includes(marker));
  const lostMarker = await recover(HISTORY, [command({ payload: { prompt: '[This machine (pi) restarted mid-turn and …]' } })]);
  assert.match(lostMarker.prompt, /^\[Your machine \(pi\) stopped responding/);
  assert.deepEqual(lostMarker.carried, []);
});

test('a picture with no words is recovered, and recognised once it is there', async () => {
  const pic = command({ payload: { prompt: '', attachments: ['a1.jpg'] } });
  const r = await recover(HISTORY, [pic]);
  assert.match(r.shown, /\/x\/a1\.jpg/);
  assert.equal((await recover([...HISTORY, user(5, r.carried[0].prompt)], [pic])).prompt, null);
});

test('a lost slash command is reported and not sent as text', async () => {
  const r = await recover(HISTORY, [command({ payload: { prompt: '/compact' } })]);
  assert.equal(r.prompt, null);
  assert.match(r.log.errors[0], /\/compact .*was not run again/);
});

test('a check that cannot be made is an error, and the resume goes on with what it had', async () => {
  const r = await recover(HISTORY, [], { prompt: 'hello', sb: async () => { throw new Error('fetch failed'); } });
  assert.equal(r.prompt, 'hello');
  assert.match(r.log.errors[0], /could not check .*fetch failed/);
});

test('the evacuation says the machine is dead; an ordinary move does not', () => {
  const row = { claude_session_id: CONV, repo: 'root' };
  assert.equal(mirroredPayload(row, { target: 'mac', from: 'pi', evacuated: true }).evacuated, true);
  assert.equal('evacuated' in mirroredPayload(row, { target: 'mac', from: 'pi' }), false);
});

test('a recovered message is marked carried, and one that never lands is an error', async () => {
  const cmds = [command()];
  const { carried } = await recover(HISTORY, cmds);
  const file = transcript(HISTORY), size = fs.statSync(file).size;
  const lost = logger();
  await confirmCarried({ sb: db(cmds), carried, session: 'mac-1', file, size, source: 'pi', label: 't', log: lost, timeoutMs: 50 });
  assert.equal(cmds[0].detail, 'carried to mac-1');
  assert.match(lost.errors[0], /not in its conversation/);
  fs.appendFileSync(file, `${JSON.stringify(user(90, carried[0].prompt))}\n`);
  const ok = logger();
  await confirmCarried({ sb: db(cmds), carried, session: 'mac-1', file, size, source: 'pi', label: 't', log: ok, timeoutMs: 50 });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.warns.length, 1);          // what the net caught is counted either way
});

async function fenced(after, commands, { startedAt = T0, offsetAll = false } = {}) {
  const file = transcript([...HISTORY, ...after]);
  const offset = offsetAll ? fs.statSync(file).size : Buffer.byteLength(HISTORY.map((r) => `${JSON.stringify(r)}\n`).join(''));
  const log = logger();
  await reportUncarried({ sb: db(commands), name: 'hub-a', row: { claude_session_id: CONV }, file, offset, startedAt,
                          where: 'mac', label: 't', log, againMs: 5 });
  return log.errors;
}

test('the machine that comes back reports a message nobody carried, and only that', async () => {
  const typed = 'typed in the Claude app and known to no command';
  assert.match((await fenced([user(5, typed)], []))[0], /never reached the conversation.*typed in the Claude app/);
  assert.equal((await fenced([user(3, LOST)], [command()])).length, 1);   // `done` alone is not carried
  assert.deepEqual(await fenced([user(3, LOST)], [command({ detail: 'carried to mac-1' })]), []);
  assert.deepEqual(await fenced([user(3, LOST)], [command({ kind: 'resume_mirrored', payload: { session: undefined, claude_session_id: CONV } })]), []);
  assert.deepEqual(await fenced([user(5, typed)], [], { offsetAll: true }), []);          // it went up
  assert.deepEqual(await fenced([user(5, typed)], [], { startedAt: T0 + 60_000 }), []);   // an earlier process's
  assert.deepEqual(await fenced([user(5, '[Moved from the Pi]'), user(6, '<task-notification>x</task-notification>')], []), []);
});

test('the end of a long transcript is read without reading all of it', () => {
  const big = Array.from({ length: 400 }, (_, i) => reply(-4000 + i * 10, 'x'.repeat(500)));
  const file = transcript([user(-9000, 'first'), ...big, user(3, LOST)]);
  const end = transcriptEnd(file, { chunk: 20_000 });
  assert.equal(end.whole, false);
  assert.equal(end.lastAt, T0 + 3000);
  assert.ok(end.said.some((s) => s.text === LOST));
  assert.ok(end.lastAt - end.firstAt >= 20 * 60_000);
});

test('words taken back out of the queue are not waiting any more', () => {
  const q = (operation, content) => JSON.stringify({ type: 'queue-operation', operation, timestamp: at(1), content });
  assert.equal(promptsIn([q('enqueue', 'a'), q('enqueue', 'b'), q('dequeue')]).queued.length, 1);
  assert.equal(promptsIn([q('enqueue', 'a'), q('remove', 'a')]).queued.length, 0);
  assert.equal(promptsIn([q('enqueue', 'a'), q('popAll')]).queued.length, 0);
});

test('what was said before a /clear is not sent into the conversation that began with it', async () => {
  const cleared = [user(120, '<command-name>/clear</command-name>'), user(200, 'something new entirely'), reply(210, 'Done.')];
  const said = { kind: 'follow_up', updated: at(2) };
  assert.equal((await recover(cleared, [command(said)])).prompt, null);
  const rows = [{ id: 'hub-a', command_id: 'c1' }];
  assert.equal((await recover(cleared, [command({ kind: 'open_session', updated: at(2) })], { rows })).prompt, null);
  // Sent before it and typed after it (held behind a dialog): this conversation's, and lost if it is not here.
  assert.equal((await recover(cleared, [command({ ...said, updated: at(130) })])).shown, LOST);
});
