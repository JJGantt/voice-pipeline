import { test } from 'node:test';
import assert from 'node:assert/strict';
import { listHubSessions } from '../tmuxlist.js';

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
