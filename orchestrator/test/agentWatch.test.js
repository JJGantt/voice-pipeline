// The agents a session starts, followed from their transcripts to the hub: what of a transcript is sent, when one is
// over, and that the hub ends up holding every step whatever fails on the way.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { step } from '../src/sessionWatch.js';
import { agentStep, newAgent, sendAgent, settleReply, stateOf, watchAgents } from '../src/agentWatch.js';

const T = '2026-12-31T10:00:00.000Z';
const user = (content, more = {}) => ({ type: 'user', uuid: 'u' + Math.random(), timestamp: T, message: { role: 'user', content }, ...more });
let m = 0;
const says = (...content) => ({ type: 'assistant', timestamp: T, message: { id: 'm' + ++m, role: 'assistant', content } });
// Claude Code writes one record per block, all under the one message's id.
const split = (...content) => { const id = 'm' + ++m; return content.map((b) => ({ type: 'assistant', timestamp: T, message: { id, role: 'assistant', content: [b] } })); };
const text = (t) => ({ type: 'text', text: t });
const call = (name, input = {}, id = 'toolu_' + name) => ({ type: 'tool_use', id, name, input });
const read = (...records) => { const a = newAgent('a1'); for (const r of records) agentStep(a, r, step); settleReply(a); return a.events; };
const told = (evs) => evs.map((e) => [e.n, e.state, e.text]);
const until = async (ok, what) => { for (let i = 0; i < 200; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 25)); } assert.fail('never: ' + what); };

test('its task, its steps, what it says between them and its report are one numbered list', () => {
  assert.deepEqual(told(read(user('Find the bug'), ...split(text('Looking.'), call('Bash', { command: 'ls' })),
    user([{ type: 'tool_result', tool_use_id: 'x', content: 'a.js' }]), says(text('It is in a.js.')))), [
    [1, 'said', 'Find the bug'], [2, 'text', 'Looking.'], [3, 'tool', 'Bash {"command":"ls"}'], [4, 'reply', 'It is in a.js.']]);
});

test('a report handed back through its own call is its reply, whole, and not a tool call', () => {
  const report = 'Found.\n\n' + 'x'.repeat(3000);
  assert.deepEqual(told(read(user('Go'), says(call('SubagentHandback', { message: report })))), [[1, 'said', 'Go'], [2, 'reply', report]]);
});

test("a fork's list starts at its directive, without its parent's call or the note around it", () => {
  assert.deepEqual(told(read(says(call('Agent', { description: 'Fork it' })),
    user([{ type: 'tool_result', tool_use_id: 'x', content: 'ok' }, text('<fork-boilerplate>You are a fork.\nRules.</fork-boilerplate>\n\nBuild the page.')]),
    says(call('Bash', { command: 'ls' })))), [[1, 'said', 'Build the page.'], [2, 'tool', 'Bash {"command":"ls"}']]);
});

test('what Claude Code writes into it itself is not shown', () => {
  assert.deepEqual(told(read(user('Go'), user('<system-reminder>\nYour final', { isMeta: true }),
    user('This session is being continued', { isCompactSummary: true }), says(text('Done.')))), [[1, 'said', 'Go'], [2, 'reply', 'Done.']]);
});

test('the call that starts an agent of its own carries its id', () => {
  assert.equal(read(user('Go'), says(call('Agent', { description: 'Inner' }, 'toolu_9')))[1].call, 'toolu_9');
});

test('it is over by its sidecar, or when the process that ran it is gone', () => {
  assert.equal(stateOf({}, 1000, 0), 'running');
  assert.equal(stateOf({ finished: true }, 1000, 0), 'done');
  assert.equal(stateOf({ finished: true, stoppedByUser: true }, 1000, 0), 'stopped');
  assert.equal(stateOf({ sweptByStop: true }, 1000, 0), 'stopped');
  assert.equal(stateOf({}, 1000, 900_000), 'stopped');
  assert.equal(stateOf({}, 900_000, 900_000), 'running');
});

// A hub of its own: takes steps in order, answers how far it goes, and can be down or restarted empty.
const fakeHub = () => {
  const hub = { down: false, lists: new Map(), agents: new Map(), posts: 0 };
  hub.send = async (b) => {
    hub.posts++;
    if (hub.down) return null;
    const list = hub.lists.get(b.agent.id) || [];
    hub.lists.set(b.agent.id, list);
    for (const e of b.events) if (e.n === list.length + 1) list.push(e);
    hub.agents.set(b.agent.id, { ...b.agent, session: b.session });
    return { have: list.length };
  };
  return hub;
};

test('a long backlog goes in pieces, and a hub that lost its list is given all of it again', async () => {
  const hub = fakeHub(), a = newAgent('a1', { description: 'Long' });
  for (let i = 1; i <= 950; i++) a.events.push({ state: 'tool', text: 's' + i, n: i });
  assert.equal(await sendAgent(a, 's', hub.send), true);
  assert.equal(hub.lists.get('a1').length, 950);
  hub.lists.clear();
  a.events.push({ state: 'tool', text: 's951', n: 951 });
  assert.equal(await sendAgent(a, 's', hub.send), true);
  assert.deepEqual(hub.lists.get('a1').map((e) => e.n), a.events.map((e) => e.n));
});

test('a hub that keeps answering without taking anything is not asked for ever', async () => {
  const a = newAgent('a1');
  a.events.push({ state: 'tool', text: 'x', n: 1 });
  let n = 0;
  assert.equal(await sendAgent(a, 's', async () => { n++; return { have: 0 }; }), false);
  assert.ok(n <= 3);
});

const project = () => fs.mkdtempSync(path.join(os.tmpdir(), 'agentwatch-'));
const lines = (...r) => r.map((x) => JSON.stringify(x) + '\n').join('');

test('an agent started later is followed from its first line to its end, without a tick', async () => {
  const dir = project(), hub = fakeHub(), subs = path.join(dir, 'conv', 'subagents');
  const w = watchAgents('hub-1', path.join(dir, 'conv.jsonl'), step, { send: hub.send });
  try {
    await new Promise((r) => setTimeout(r, 200));
    fs.mkdirSync(subs, { recursive: true });
    const meta = path.join(subs, 'agent-a1.meta.json'), log = path.join(subs, 'agent-a1.jsonl');
    fs.writeFileSync(meta, JSON.stringify({ description: 'Find it', toolUseId: 'toolu_1' }));
    fs.writeFileSync(log, lines(user('Go')));
    await until(() => hub.lists.get('a1')?.length === 1, 'its task');
    assert.deepEqual([hub.agents.get('a1').label, hub.agents.get('a1').call, hub.agents.get('a1').state, hub.agents.get('a1').session], ['Find it', 'toolu_1', 'running', 'hub-1']);
    // A line half written is waited for.
    const l = lines(says(call('Bash', { command: 'ls' })));
    fs.appendFileSync(log, l.slice(0, 40));
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(hub.lists.get('a1').length, 1);
    fs.appendFileSync(log, l.slice(40));
    await until(() => hub.lists.get('a1').length === 2, 'its step');
    fs.appendFileSync(log, lines(says(text('Found.'))));
    fs.writeFileSync(meta, JSON.stringify({ description: 'Find it', toolUseId: 'toolu_1', finished: true }));
    await until(() => hub.agents.get('a1').state === 'done' && hub.lists.get('a1').length === 3, 'its end');
    assert.equal(hub.agents.get('a1').ended, T);
    assert.equal(hub.lists.get('a1')[2].state, 'reply');
  } finally { w.stop(); fs.rmSync(dir, { recursive: true }); }
});

test('what a hub that was down missed is sent by the next look, and an old agent is left alone', async () => {
  const dir = project(), hub = fakeHub(), subs = path.join(dir, 'conv', 'subagents');
  fs.mkdirSync(subs, { recursive: true });
  for (const id of ['new', 'old']) {
    fs.writeFileSync(path.join(subs, `agent-${id}.meta.json`), JSON.stringify({ description: id, finished: true }));
    fs.writeFileSync(path.join(subs, `agent-${id}.jsonl`), lines(user('Go'), says(text('Done.'))));
  }
  const days = new Date(Date.now() - 3 * 86400_000);
  for (const f of ['agent-old.meta.json', 'agent-old.jsonl']) fs.utimesSync(path.join(subs, f), days, days);
  hub.down = true;
  const w = watchAgents('hub-2', path.join(dir, 'conv.jsonl'), step, { send: hub.send });
  try {
    await until(() => hub.posts > 0, 'a first try');
    hub.down = false;
    await w.look();
    await w.look();
    assert.deepEqual([...hub.lists.keys()], ['new']);
    assert.equal(hub.lists.get('new').length, 2);
    const posts = hub.posts;
    await w.look();
    assert.equal(hub.posts, posts, 'nothing new is not sent again');
  } finally { w.stop(); fs.rmSync(dir, { recursive: true }); }
});
