import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { watchStdout } from '../src/stdoutGone.js';

function harness() {
  const stream = new EventEmitter();
  const calls = { warn: [], error: [], exit: [] };
  let done;
  const exited = new Promise((r) => { done = r; });
  watchStdout(stream, {
    warn: async (m) => { calls.warn.push(m); },
    error: async (m) => { calls.error.push(m); },
    exit: (c) => { calls.exit.push(c); done(); },
  });
  return { stream, calls, exited };
}

test('EPIPE on stdout is the session leaving: an occurrence and a clean exit', async () => {
  const { stream, calls, exited } = harness();
  stream.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  await exited;
  assert.equal(calls.warn.length, 1);
  assert.match(calls.warn[0], /closed its pipe \(EPIPE\)/);
  assert.deepEqual(calls.error, []);
  assert.deepEqual(calls.exit, [0]);
});

test('a destroyed stream is the same exit', async () => {
  const { stream, calls, exited } = harness();
  stream.emit('error', Object.assign(new Error('destroyed'), { code: 'ERR_STREAM_DESTROYED' }));
  await exited;
  assert.equal(calls.warn.length, 1);
  assert.deepEqual(calls.exit, [0]);
});

test('any other write failure stays an error and exits 1', async () => {
  const { stream, calls, exited } = harness();
  stream.emit('error', Object.assign(new Error('boom'), { code: 'EIO' }));
  await exited;
  assert.deepEqual(calls.warn, []);
  assert.match(calls.error[0], /writing to the session failed: boom/);
  assert.deepEqual(calls.exit, [1]);
});

test('a second error after the first is ignored', async () => {
  const { stream, calls, exited } = harness();
  stream.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  stream.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
  await exited;
  assert.equal(calls.warn.length, 1);
  assert.deepEqual(calls.exit, [0]);
});
