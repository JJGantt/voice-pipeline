import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sweepScratchpads } from '../scratch.js';

const HOUR = 3600 * 1000;

function pads(t, ...names) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const n of names) {
    fs.mkdirSync(path.join(root, n, 'scratchpad'), { recursive: true });
    fs.writeFileSync(path.join(root, n, 'scratchpad', 'rows.json'), '[]');
  }
  return root;
}

test('a scratchpad unused for six hours goes', (t) => {
  const root = pads(t, '111111111111');
  assert.deepEqual(sweepScratchpads(root, { now: Date.now() + 7 * HOUR, inUse: () => [] }), ['111111111111']);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('one written within six hours stays, however deep the write', (t) => {
  const root = pads(t, '111111111111');
  const now = Date.now() + 7 * HOUR;
  const deep = path.join(root, '111111111111', 'scratchpad', 'rows.json');
  fs.utimesSync(deep, new Date(now - HOUR), new Date(now - HOUR));
  assert.deepEqual(sweepScratchpads(root, { now, inUse: () => [] }), []);
  assert.ok(fs.existsSync(deep));
});

test('one a process has open or is working in stays; its neighbour goes', (t) => {
  const root = pads(t, '111111111111', '222222222222', '333333333333');
  const inUse = () => [path.join(root, '111111111111', 'scratchpad', 'rows.json'), path.join(root, '222222222222')];
  assert.deepEqual(sweepScratchpads(root, { now: Date.now() + 7 * HOUR, inUse }), ['333333333333']);
});

test('nothing goes when open files cannot be listed', (t) => {
  const root = pads(t, '111111111111');
  t.mock.method(console, 'error', () => {});
  const inUse = () => { throw new Error('no /proc'); };
  assert.deepEqual(sweepScratchpads(root, { now: Date.now() + 7 * HOUR, inUse }), []);
  assert.equal(console.error.mock.callCount(), 1);
});

test('only folders named as scratchpads are touched, and no folder is no error', (t) => {
  const root = pads(t, 'notes');
  assert.deepEqual(sweepScratchpads(root, { now: Date.now() + 7 * HOUR, inUse: () => [] }), []);
  assert.deepEqual(sweepScratchpads(path.join(root, 'missing')), []);
});
