import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { trimLog, sweepOld } from '../src/sweepFiles.js';

const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-'));

test('a log over its limit keeps its newest whole lines, and its open writer goes on appending', () => {
  const f = path.join(dir(), 'x.log');
  const fd = fs.openSync(f, 'a');
  for (let i = 0; i < 100; i += 1) fs.writeSync(fd, `line ${i}\n`);
  assert.equal(trimLog(f, 500, 100), true);
  fs.writeSync(fd, 'after\n');
  fs.closeSync(fd);
  const lines = fs.readFileSync(f, 'utf8').trim().split('\n');
  assert.ok(fs.statSync(f).size <= 110);
  assert.match(lines[0], /^line \d+$/);
  assert.deepEqual(lines.slice(-2), ['line 99', 'after']);
});

test('a log under its limit, or not there, is left alone', () => {
  const f = path.join(dir(), 'x.log');
  assert.equal(trimLog(f), false);
  fs.writeFileSync(f, 'short\n');
  assert.equal(trimLog(f, 500, 100), false);
  assert.equal(fs.readFileSync(f, 'utf8'), 'short\n');
});

test('only matching files past their age go', () => {
  const d = dir();
  for (const n of ['incident-old.log', 'incident-new.log', 'other.log']) fs.writeFileSync(path.join(d, n), '');
  const old = new Date(Date.now() - 20 * 86400000);
  fs.utimesSync(path.join(d, 'incident-old.log'), old, old);
  fs.utimesSync(path.join(d, 'other.log'), old, old);
  assert.equal(sweepOld(d, /^incident-.*\.log$/, 14 * 86400000), 1);
  assert.deepEqual(fs.readdirSync(d).sort(), ['incident-new.log', 'other.log']);
});
