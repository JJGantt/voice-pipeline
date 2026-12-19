import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isHusk, alreadyGone, LAUNCH_WINDOW_MS } from '../husk.js';

const NOW = 1_800_000_000_000;

test('a pane with its agent running is never a husk', () => {
  assert.equal(isHusk({ alive: true, created: NOW - 10 * LAUNCH_WINDOW_MS }, NOW), false);
});

test('a pane still being launched is left alone', () => {
  assert.equal(isHusk({ alive: false, created: NOW }, NOW), false);
  assert.equal(isHusk({ alive: false, created: NOW - LAUNCH_WINDOW_MS + 1000 }, NOW), false);
});

test('an agent-less pane older than the launch window is a husk', () => {
  assert.equal(isHusk({ alive: false, created: NOW - LAUNCH_WINDOW_MS }, NOW), true);
  assert.equal(isHusk({ alive: false, created: NOW - 3_600_000 }, NOW), true);
});

test('an unknown creation time counts as old', () => {
  assert.equal(isHusk({ alive: false, created: 0 }, NOW), true);
});

test('the window outlasts the wait for a launch to come up', async () => {
  // bindWhenUp polls 90 times at 1s; a reap inside that wait is the race this guards.
  assert.ok(LAUNCH_WINDOW_MS > 90 * 1000);
});

test('a husk that closed itself before the kill counts as reaped, any other kill failure does not', () => {
  const fail = (stderr) => Object.assign(new Error(`Command failed: tmux kill-session\n${stderr}`), { stderr });
  assert.equal(alreadyGone(fail('no server running on /tmp/tmux-0/default\n')), true);
  assert.equal(alreadyGone(fail("can't find session: hub-x\n")), true);
  assert.equal(alreadyGone(fail('error connecting to /tmp/tmux-0/default (Permission denied)\n')), false);
  assert.equal(alreadyGone(Object.assign(new Error('Command failed'), { killed: true, signal: 'SIGTERM', stderr: '' })), false);
});
