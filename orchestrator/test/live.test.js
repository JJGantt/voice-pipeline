import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyMiss, stalled } from '../src/live.js';

test('a missed beat is sorted by where it failed', () => {
  // The OS failed it locally: the machine's own network, whatever a probe says.
  for (const code of ['ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT']) {
    assert.equal(classifyMiss(code, true), 'network down');
  }
  // Ambiguous (a reset, the 5s abort): decided by whether an independent host answered.
  assert.equal(classifyMiss('ECONNRESET', false), 'network down');
  assert.equal(classifyMiss('TimeoutError', false), 'network down');
  assert.equal(classifyMiss('ECONNRESET', true), 'responder unreachable');
  assert.equal(classifyMiss('ECONNREFUSED', true), 'responder unreachable');
});

test('a beat sent late because the process was blocked is a stall, ordinary timer jitter is not', () => {
  assert.equal(stalled(5000, 5000), 0);
  assert.equal(stalled(6500, 5000), 0);
  assert.equal(stalled(20000, 5000), 15000);
});
