import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { exited, closeProcess } from '../src/exit.js';

const steps = (dieAfter) => {
  const did = [];
  let dead = false;
  const act = (what) => { did.push(what); if (what === dieAfter) dead = true; };
  return { did, opts: { ask: async () => act('ask'), kill: () => act('term'), last: async () => act('last'), gone: async () => dead } };
};

test('a process that takes /exit is not signalled', async () => {
  const s = steps('ask');
  await closeProcess(1, s.opts);
  assert.deepEqual(s.did, ['ask']);
});

test('one that ignores /exit is terminated, then loses its terminal', async () => {
  const a = steps('term'), b = steps('last');
  await closeProcess(1, a.opts); await closeProcess(1, b.opts);
  assert.deepEqual(a.did, ['ask', 'term']);
  assert.deepEqual(b.did, ['ask', 'term', 'last']);
});

test('one that outlives everything is an error, so nothing marks it closed', async () => {
  await assert.rejects(closeProcess(77, steps(null).opts), /77 is still running/);
});

test('exited: false while a real process runs, true once it has gone', async () => {
  const p = spawn('sleep', ['30']);
  assert.equal(await exited(p.pid, 50), false);
  p.kill();
  await new Promise((r) => p.on('exit', r));
  assert.equal(await exited(p.pid, 50), true);
});
