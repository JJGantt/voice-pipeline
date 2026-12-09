import { test } from 'node:test';
import assert from 'node:assert/strict';
import { idleSince } from '../src/idle.js';

test('a resumed row is idle from its own start, not from the inherited last turn', () => {
  const row = { started: '2026-12-09T23:32:55Z', active_at: '2026-12-09T01:57:26Z' };
  assert.equal(idleSince(row), Date.parse('2026-12-09T23:32:55Z'));
});

test('a row with a turn after its start is idle from that turn', () => {
  const row = { started: '2026-12-09T10:00:00Z', active_at: '2026-12-09T11:00:00Z' };
  assert.equal(idleSince(row), Date.parse('2026-12-09T11:00:00Z'));
});

test('a row with no turn yet is idle from its start', () => {
  assert.equal(idleSince({ started: '2026-12-09T10:00:00Z', active_at: null }), Date.parse('2026-12-09T10:00:00Z'));
});

test('a row with neither time is never judged idle', () => {
  assert.equal(Date.now() - idleSince({}) >= 1, false);
});
