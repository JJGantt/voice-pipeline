import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ownerOf } from '../owner.js';

// pid 10 is session a's claude, 20 session b's; 5 is the tmux server above both.
const sessions = [{ name: 'hub-a', pid: 10 }, { name: 'hub-b', pid: 20 }];
const ppid = new Map([[5, 1], [10, 5], [20, 5], [11, 10], [12, 11], [30, 1], [31, 30]]);
const who = (pid, inSession, isSupervisor = false) => ownerOf({ pid, inSession, sessions, ppid, isSupervisor });

test('a session owns its agent and everything under it, wherever they are found', () => {
  assert.deepEqual(who(10, 'hub-a'), { session: 'hub-a' });
  assert.deepEqual(who(12, 'hub-a'), { session: 'hub-a' });
  assert.deepEqual(who(12, null), { session: 'hub-a' }, 'found in the unit itself, it is moved to its session');
});

test('a command a live session detached is still its own, and so is what that command started', () => {
  assert.deepEqual(who(30, 'hub-a'), { session: 'hub-a' });
  assert.deepEqual(who(31, 'hub-b'), { session: 'hub-b' });
});

test('what a closed session left behind is a leftover', () => {
  assert.equal(who(30, 'hub-gone'), null);
  assert.equal(who(30, null), null);
});

test('the daemon and the tmux server are the supervisor, and own no session', () => {
  assert.deepEqual(who(5, null, true), { supervisor: true });
  assert.deepEqual(who(30, null, true), { supervisor: true });
});
