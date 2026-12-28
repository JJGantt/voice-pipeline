// node --test orchestrator/test/*.test.js  (or `npm test` in orchestrator/)
import test from 'node:test';
import assert from 'node:assert/strict';
import { expectPrompt, step, turnEndBody } from '../src/sessionWatch.js';

const fresh = (id) => ({ id, said: null, queue: [], echo: null, turn: null, onActivity() {} });
const user = (text) => ({ type: 'user', uuid: `u-${text.length}`, timestamp: '2026-10-22T19:57:25.595Z',
                          message: { role: 'user', content: text } });
const run = (st, d, live) => { const out = []; step(st, d, (b) => out.push(b), live); return out; };

// A resumed session writes its first prompt before the watcher attaches, so it is read as PREFIX
// (live = false). The words were sent from a device holding a placeholder for them; the frame has to
// carry that device's id back or the placeholder stays under the whole turn.
test('a prompt read as prefix claims the id it was typed with', () => {
  expectPrompt('hub-a', 'Okay, a couple things.\nGo ahead.', 'msg-1');
  const [said] = run(fresh('hub-a'), user('Okay, a couple things.\nGo ahead.'), false);
  assert.equal(said.state, 'said');
  assert.equal(said.cmd, 'msg-1');
});

test('a prompt read live claims the id it was typed with', () => {
  expectPrompt('hub-b', 'next thing', 'msg-2');
  const [said] = run(fresh('hub-b'), user('next thing'), true);
  assert.equal(said.cmd, 'msg-2');
});

test('an id is claimed once', () => {
  expectPrompt('hub-c', 'same words', 'msg-3');
  assert.equal(run(fresh('hub-c'), user('same words'), true)[0].cmd, 'msg-3');
  assert.equal(run(fresh('hub-c'), user('same words'), true)[0].cmd, undefined);
});

test('words nobody registered carry no id', () => {
  expectPrompt('hub-d', 'what was typed', 'msg-4');
  assert.equal(run(fresh('hub-d'), user('something else'), false)[0].cmd, undefined);
  assert.equal(run(fresh('hub-e'), user('what was typed'), false)[0].cmd, undefined);
});

// A resumed session whose first turn ends before the watcher attaches is reported only by the tick,
// from the transcript. Its prompt still has to carry the sender's id, or the sender waits for an
// answer it already has.
test('a turn end the watcher missed claims the id its prompt was typed with', () => {
  expectPrompt('hub-r', 'resumed words', 'msg-r');
  const tail = { lastReply: 'Answered.', lastPrompt: 'resumed words', replyAt: '2026-12-02T01:48:41Z' };
  assert.equal(turnEndBody('hub-r', tail).prompt_cmd, 'msg-r');
  assert.equal(turnEndBody('hub-r', tail).prompt_cmd, undefined);
});

test('a turn end with its list leaves the id to the prompt frame in it', () => {
  expectPrompt('hub-s', 'watched words', 'msg-s');
  const tail = { lastReply: 'Answered.', lastPrompt: 'watched words' };
  assert.equal(turnEndBody('hub-s', tail, { key: 't1', events: [] }).prompt_cmd, undefined);
});

// Parking a session types `/exit` into it. That is the machine closing the session, not the user
// speaking, so no surface may show it as the user's words, and the turn before it stands.
test('the /exit that parks a session is not shown as the user\'s words', () => {
  const st = fresh('hub-x');
  run(st, user('real question'), true);
  const turn = st.turn;
  const exit = '<command-name>/exit</command-name>\n            <command-message>exit</command-message>\n            <command-args></command-args>';
  assert.deepEqual(run(st, user(exit), true), []);
  assert.equal(st.turn, turn);
  assert.deepEqual(run(st, { type: 'queue-operation', operation: 'enqueue', content: '/exit' }, true), []);
  // Another slash command is still what the user typed.
  assert.equal(run(st, user('<command-name>/model</command-name><command-args>opus</command-args>'), true)[0].text, '/model opus');
});

// A turn end the hub never hears is never sent again (the tick reads the row, which says reported), so
// the conversation would show the prompt with no reply under it.
test('a turn end is sent until the hub takes it', async () => {
  const { pushUntilHeard } = await import('../src/sessionWatch.js');
  const answers = [null, null, {}];
  let tries = 0;
  const logged = { warn: [], error: [] };
  const was = { warn: console.warn, error: console.error };
  console.warn = (m) => logged.warn.push(m);
  console.error = (m) => logged.error.push(m);
  try {
    const heard = await pushUntilHeard({ session: 'mac-77' }, 'turn end',
      { send: async () => answers[tries++], waits: [0, 0, 0] });
    assert.deepEqual(heard, {});
  } finally { Object.assign(console, was); }
  assert.equal(tries, 3);
  assert.match(logged.warn.join('\n'), /reached the hub only on try 3/);
  assert.match(logged.warn[0], /mac-77/);
  assert.doesNotMatch(logged.warn[0].split('\n')[0], /mac-77/);   // reports are counted by their first line
  assert.deepEqual(logged.error, []);
});

test('a turn end gives up after its last wait and says so', async () => {
  const { pushUntilHeard } = await import('../src/sessionWatch.js');
  let tries = 0;
  const errors = [];
  const was = console.error;
  console.error = (m) => errors.push(m);
  try {
    const heard = await pushUntilHeard({ session: 's' }, 'turn end',
      { send: async () => { tries++; return null; }, waits: [0, 0] });
    assert.equal(heard, null);
  } finally { console.error = was; }
  assert.equal(tries, 3);
  assert.match(errors.join('\n'), /never reached the hub/);
});

// A RESUMED SESSION IS WATCHED FROM ITS LAUNCH (pi-desk startSession). Left to the next reconcile pass, its
// prompt and first steps reached the hub only as one replayed burst, over a minute late.
test('a session watched at launch reports its prompt as it is written', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { watchTranscript, syncSessionWatch, detach } = await import('../src/sessionWatch.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-'));
  const file = path.join(dir, 't.jsonl');
  fs.writeFileSync(file, JSON.stringify(user('an earlier turn')) + '\n');
  const seen = [];
  const started = new Promise((resolve) => {
    assert.equal(watchTranscript({ id: 'hub-launch', transcript_path: file }, () => {},
      (id, at) => { seen.push(id); resolve(at); }, () => {}, () => {}, { launched: true }), true);
  });
  // A reconcile pass that read its rows before the launch lists nothing; the watch has to survive it.
  syncSessionWatch([], () => {});
  // A write in the same instant the watch is set up can land before FSEvents is listening; a session's
  // own first write comes seconds after its launch.
  await new Promise((r) => setTimeout(r, 150));
  fs.appendFileSync(file, JSON.stringify(user('the words it was resumed with')) + '\n');
  const at = await Promise.race([started, new Promise((r) => setTimeout(() => r('timeout'), 3000))]);
  detach('hub-launch');
  fs.rmSync(dir, { recursive: true, force: true });
  assert.notEqual(at, 'timeout');
  assert.deepEqual(seen, ['hub-launch']);
});

// A NEW SESSION IS BOUND BEFORE ITS TRANSCRIPT EXISTS. claude writes its process record seconds before it
// creates the transcript; a watch that gave up on the missing file attached only at the next sync, so the
// session's first turn reached the hub as one burst after the hub had reported its thread empty.
test('a session bound before its transcript exists is watched from the moment the file appears', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { syncSessionWatch, detach } = await import('../src/sessionWatch.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-'));
  const file = path.join(dir, 'new.jsonl');
  const seen = [];
  const started = new Promise((resolve) => {
    syncSessionWatch([{ id: 'hub-new', status: 'resident', transcript_path: file }], () => {},
      (id, at) => { seen.push(id); resolve(at); });
  });
  await new Promise((r) => setTimeout(r, 150));
  fs.writeFileSync(file, JSON.stringify(user('its first prompt')) + '\n');
  await new Promise((r) => setTimeout(r, 150));
  fs.appendFileSync(file, JSON.stringify(user('and what follows')) + '\n');
  const at = await Promise.race([started, new Promise((r) => setTimeout(() => r('timeout'), 3000))]);
  detach('hub-new');
  fs.rmSync(dir, { recursive: true, force: true });
  assert.notEqual(at, 'timeout');
  assert.equal(seen[0], 'hub-new');
});

test('a session that ends before its transcript appears is no longer waited for', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { syncSessionWatch, turnEvents } = await import('../src/sessionWatch.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-'));
  const file = path.join(dir, 'gone.jsonl');
  let fired = false;
  syncSessionWatch([{ id: 'hub-gone', status: 'resident', transcript_path: file }], () => {}, () => { fired = true; });
  syncSessionWatch([], () => {});
  fs.writeFileSync(file, JSON.stringify(user('never watched')) + '\n');
  fs.appendFileSync(file, JSON.stringify(user('still not')) + '\n');
  await new Promise((r) => setTimeout(r, 500));
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(fired, false);
  assert.equal(turnEvents('hub-gone'), null);
});

test('a watch not started at a launch is dropped by a sync that does not list it', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { watchTranscript, syncSessionWatch } = await import('../src/sessionWatch.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-'));
  const file = path.join(dir, 't.jsonl');
  fs.writeFileSync(file, '');
  let fired = false;
  watchTranscript({ id: 'hub-plain', transcript_path: file }, () => {}, () => { fired = true; });
  syncSessionWatch([], () => {});
  await new Promise((r) => setTimeout(r, 150));
  fs.appendFileSync(file, JSON.stringify(user('not watched any more')) + '\n');
  await new Promise((r) => setTimeout(r, 500));
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(fired, false);
});

// A CODEX SESSION ATTACHED TO MID-TURN. A resume writes `task_started` and the words it was resumed with
// before the watch attaches, so they are read as the turn's prefix; a prefix read that could not find a
// rollout's turn start reported the rest of the turn with no prompt, and the sender's placeholder stayed.
const rollout = {
  start: (turn) => ({ timestamp: '2026-12-06T04:42:20.530Z', type: 'event_msg', payload: { type: 'task_started', turn_id: turn } }),
  said: (text) => ({ timestamp: '2026-12-06T04:42:20.855Z', type: 'event_msg',
                     payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text }] } } }),
  tool: (cmd) => ({ timestamp: '2026-12-06T04:42:39.712Z', type: 'response_item',
                    payload: { type: 'custom_tool_call', name: 'exec', input: cmd } }),
};

test('a Codex prompt written before the watch attached is reported with its sender\'s id', async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { watchTranscript, turnEvents, detach } = await import('../src/sessionWatch.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sw-'));
  const file = path.join(dir, 'rollout.jsonl');
  const lines = (...ds) => ds.map((d) => JSON.stringify(d) + '\n').join('');
  fs.writeFileSync(file, lines(rollout.start('t-old'), rollout.said('an earlier turn'),
                               { type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'done' } },
                               rollout.start('t-resumed'), rollout.said('why the mismatch?')));
  expectPrompt('hub-codex', 'why the mismatch?', 'msg-codex');
  assert.equal(watchTranscript({ id: 'hub-codex', transcript_path: file }, () => {}), true);
  await new Promise((r) => setTimeout(r, 150));
  fs.appendFileSync(file, lines(rollout.tool('ssh pi hostname')));
  let events = null;
  for (let i = 0; i < 30 && !(events && events.length >= 2); i++) {
    await new Promise((r) => setTimeout(r, 100));
    events = turnEvents('hub-codex');
  }
  detach('hub-codex');
  fs.rmSync(dir, { recursive: true, force: true });
  assert.ok(events, 'the watch saw the new record');
  assert.equal(events[0].state, 'said');
  assert.equal(events[0].text, 'why the mismatch?');
  assert.equal(events[0].cmd, 'msg-codex');
  assert.equal(events[0].turn, 't-resumed');
  assert.equal(events[1].state, 'tool');
  assert.equal(events[1].n, 2);
});
