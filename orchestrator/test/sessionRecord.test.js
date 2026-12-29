import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'records-'));
process.env.CLAUDE_SESSIONS_DIR = dir;
process.env.HOME = dir;   // projectDir: the transcripts these records name
const { projectDir } = await import('../src/transcripts.js');
const { sessionOf, backgroundOf } = await import('../src/discover.js');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const put = (pid, record) => fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify(record));

test('a record in the known form is read and nothing is reported', (t) => {
  const error = t.mock.method(console, 'error', () => {});
  for (const [pid, status, busy] of [[1, 'busy', true], [2, 'idle', false], [3, 'waiting', null], [4, 'shell', null], [5, undefined, null]]) {
    put(pid, { sessionId: 'a', cwd: '/x', status });
    assert.equal(sessionOf(pid).busy, busy);
  }
  assert.equal(sessionOf(99), null, 'no record');
  assert.equal(error.mock.callCount(), 0);
});

test('a record that no longer names its session, or a status never seen, is reported once per process', (t) => {
  const error = t.mock.method(console, 'error', () => {});
  put(11, { session: 'a', cwd: '/x', status: 'idle' });
  assert.equal(sessionOf(11), null);
  assert.equal(sessionOf(11), null);
  put(12, { sessionId: 'a', cwd: '/x', status: 'thinking' });
  assert.equal(sessionOf(12).busy, null);
  const said = error.mock.calls.map((c) => c.arguments[0]);
  assert.equal(said.length, 2);
  assert.match(said[0], /no sessionId/);
  assert.match(said[1], /unknown status "thinking"/);
});

// A busy record, its transcript, and the agents it has running.
let n = 100;
function busySession({ turns, agent, since = Date.now() - 3600e3 }) {
  const pid = n++, cwd = `/repo-${pid}`, sessionId = `c${pid}`;
  put(pid, { pid, sessionId, cwd, status: 'busy', startedAt: since, statusUpdatedAt: since, version: 'x' });
  fs.mkdirSync(path.join(projectDir(cwd), sessionId, 'subagents'), { recursive: true });
  const file = path.join(projectDir(cwd), `${sessionId}.jsonl`);
  fs.writeFileSync(file, turns.map((r) => JSON.stringify(r) + '\n').join(''));
  if (agent) fs.writeFileSync(path.join(projectDir(cwd), sessionId, 'subagents', 'agent-1.meta.json'), JSON.stringify(agent));
  return { pid, file };
}
const at = (minAgo) => new Date(Date.now() - minAgo * 60e3).toISOString();
const asked = (m) => ({ type: 'user', timestamp: at(m), message: { content: 'build it' } });
const replied = (m) => ({ type: 'assistant', timestamp: at(m), message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Two jobs are running.' }] } });
const AGENT = { description: 'Build muscle groups', requestShape: 'background' };

test('busy after the turn ended, with a background agent running, is between turns and names the agent', async () => {
  const { pid, file } = busySession({ turns: [asked(30), replied(25)], agent: AGENT });
  const s = sessionOf(pid);
  assert.equal(s.busy, false);
  assert.equal(s.agentsOnly, true);
  assert.deepEqual((await backgroundOf(s, file)).bg_agents, ['Build muscle groups']);
  // The next message starts a turn; the record has not moved.
  fs.appendFileSync(file, JSON.stringify(asked(0)) + '\n');
  assert.equal(sessionOf(pid).busy, true);
  assert.equal(sessionOf(pid).agentsOnly, false);
  fs.appendFileSync(file, JSON.stringify(replied(0)) + '\n');
  assert.equal(sessionOf(pid).busy, false);
});

test('busy stays a turn when no turn has finished, the transcript is missing, or the agent has ended', (t) => {
  t.mock.method(console, 'error', () => {});
  assert.equal(sessionOf(busySession({ turns: [asked(30)], agent: AGENT }).pid).busy, true);
  const gone = busySession({ turns: [], agent: AGENT });
  fs.rmSync(gone.file);
  assert.equal(sessionOf(gone.pid).busy, true);
  assert.equal(sessionOf(busySession({ turns: [asked(30), replied(25)], agent: { ...AGENT, finished: true } }).pid).busy, true);
});

test('busy long after a finished turn with no agent running is reported once', (t) => {
  const error = t.mock.method(console, 'error', () => {});
  const { pid } = busySession({ turns: [asked(30), replied(25)] });
  sessionOf(pid); sessionOf(pid);
  sessionOf(busySession({ turns: [asked(30), replied(2)] }).pid);
  sessionOf(busySession({ turns: [asked(30)] }).pid);
  assert.equal(error.mock.callCount(), 1);
  assert.match(error.mock.calls[0].arguments[0], /says busy long after the turn ended/);
});
