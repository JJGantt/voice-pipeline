import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markTurnStart } from '../src/turnStart.js';

const settle = () => new Promise((r) => setTimeout(r, 20));

test('a turn-start write that fails is an occurrence, not an error, and the reconcile pass runs early', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  const error = t.mock.method(console, 'error', () => {});
  let passes = 0;
  await markTurnStart('[desk-sessions]', async () => { throw new Error('fetch failed'); }, () => { passes += 1; }, { delay: 1 });
  await settle();
  assert.equal(passes, 1);
  assert.equal(error.mock.callCount(), 0);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /^\[desk-sessions\] turn-start patch \(will retry\): fetch failed$/);
});

test('a turn-start write that lands reports nothing and runs no extra pass', async (t) => {
  const warn = t.mock.method(console, 'warn', () => {});
  let passes = 0;
  await markTurnStart('[desk-sessions]', async () => {}, () => { passes += 1; }, { delay: 1 });
  await settle();
  assert.equal(passes, 0);
  assert.equal(warn.mock.callCount(), 0);
});
