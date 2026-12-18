// A follow-up is typed into a row's tty only while the row's process still exists (commands.js deliver).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rowProcessGone, pidAlive } from '../src/discover.js';

const row = { id: 'mac-aac6586d', pid: 91548, tty: '/dev/ttys003', worker: 'desk' };

test('a row whose process left no record and is not running is gone', () => {
  assert.equal(rowProcessGone(row, null, () => false), true);
});

test('a row with a live Claude Code record is not gone', () => {
  assert.equal(rowProcessGone(row, { claudeId: 'x' }, () => false), false);
});

test('a running process that has not written its record yet is not gone', () => {
  assert.equal(rowProcessGone(row, null, () => true), false);
});

test('a row with no pid yet (still launching) is not judged', () => {
  assert.equal(rowProcessGone({ ...row, pid: null }, null, () => false), false);
});

test('a Codex row is not judged by the Claude record', () => {
  assert.equal(rowProcessGone({ ...row, agent: 'codex' }, null, () => false), false);
});

test('the default check sees this process alive', () => {
  assert.equal(pidAlive(process.pid), true);
});
