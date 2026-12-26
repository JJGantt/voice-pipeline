import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listHubSessions, listPanes } from '../tmuxlist.js';

const fail = (stderr, extra = {}) => Object.assign(new Error('Command failed: tmux list-sessions'), { stderr, ...extra });
const quiet = { retryMs: 0, warn: () => {} };

test('lists only hub sessions, with tmux creation time in ms', async () => {
  const run = async () => ({ stdout: 'hub-a 1700000000\nother 1700000001\nhub-b 1700000002\n' });
  assert.deepEqual(await listHubSessions(run, quiet), [
    { n: 'hub-a', created: 1700000000000 }, { n: 'hub-b', created: 1700000002000 }]);
});

test('no tmux server is an empty machine', async () => {
  for (const msg of ['no server running on /tmp/tmux-1000/default', 'error connecting to /tmp/tmux-1000/default']) {
    assert.deepEqual(await listHubSessions(async () => { throw fail(msg); }, quiet), []);
  }
});

test('one unexplained failure is retried, and the retry answers', async () => {
  let calls = 0; const warned = [];
  const run = async () => { if (calls++ === 0) throw fail('', { killed: true, signal: 'SIGTERM' }); return { stdout: 'hub-a 1\n' }; };
  assert.deepEqual(await listHubSessions(run, { retryMs: 0, warn: (m) => warned.push(m) }), [{ n: 'hub-a', created: 1000 }]);
  assert.equal(calls, 2);
  assert.match(warned[0], /killed by SIGTERM/);
});

test('a failure that persists throws instead of reading as no sessions', async () => {
  let calls = 0;
  await assert.rejects(listHubSessions(async () => { calls++; throw fail(''); }, quiet), /failed twice/);
  assert.equal(calls, 2);
});

const paneFails = (stderr) => Object.assign(new Error('Command failed'), { stderr });

test('panes answer their command and pid', async () => {
  assert.deepEqual(await listPanes(async () => ({ stdout: 'claude 4242\n' }), 'hub-a'), [{ command: 'claude', pid: 4242 }]);
});

test('a session that ended since it was listed has no panes', async () => {
  assert.deepEqual(await listPanes(async () => { throw paneFails("can't find session: hub-a"); }, 'hub-a'), []);
});

test('a pane read that fails once is retried', async () => {
  let n = 0;
  const run = async () => { if (!n++) throw paneFails(''); return { stdout: 'claude 1' }; };
  assert.equal((await listPanes(run, 'hub-a', { retryMs: 0, warn() {} })).length, 1);
});

test('a pane read that keeps failing throws instead of reading as a finished session', async () => {
  await assert.rejects(listPanes(async () => { throw paneFails(''); }, 'hub-a', { retryMs: 0, warn() {} }), /failed twice/);
});
