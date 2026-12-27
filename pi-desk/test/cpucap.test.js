import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyCap, capPercent, cpuMax, uncapped } from '../cpucap.js';

const UNIT = '/sys/fs/cgroup/system.slice/pi-desk.service';
const S = `${UNIT}/s`;
const errors = () => { const lines = []; return { lines, error: (m) => lines.push(m) }; };
const failed = (code) => Object.assign(new Error(code), { code });

// Why a process in `cg` is uncapped, with the cap reading `max`; either may be an error to throw.
const why = (cg, max = cpuMax(200)) => uncapped({
  pid: 7, sessions: S, pct: 200,
  read: (f) => {
    const v = { '/proc/7/cgroup': cg, [`${S}/cpu.max`]: max }[f];
    if (v instanceof Error) throw v;
    return v;
  },
});

test('the cap is a share of one core, over a tenth of a second', () => {
  assert.equal(cpuMax(200), '200000 100000');
  assert.equal(cpuMax(50), '50000 100000');
});

test('the cap goes on the group holding every session, once the unit hands the processor down', () => {
  const wrote = [], log = errors();
  assert.equal(applyCap({ unit: UNIT, sessions: S, pct: 150, write: (f, v) => wrote.push([f, v]), log }), true);
  assert.deepEqual(wrote, [[`${UNIT}/cgroup.subtree_control`, '+cpu'], [`${S}/cpu.max`, '150000 100000']]);
  assert.deepEqual(log.lines, []);
});

test('a cap the kernel refuses is an error, not a crash', () => {
  const log = errors();
  assert.equal(applyCap({ unit: UNIT, sessions: S, pct: 150, write: () => { throw failed('EACCES'); }, log }), false);
  assert.equal(log.lines.length, 1);
});

test('a setting that is no percentage is an error and keeps the default', () => {
  const log = errors();
  assert.equal(capPercent(undefined, 200, log), 200);
  assert.equal(capPercent('', 200, log), 200);
  assert.equal(capPercent('150', 200, log), 150);
  assert.equal(log.lines.length, 0);
  for (const bad of ['two', '0', '-5', '1.5', 'max']) assert.equal(capPercent(bad, 200, log), 200);
  assert.equal(log.lines.length, 5);
});

test('a session in its own group under the cap is fine', () => {
  assert.equal(why('0::/system.slice/pi-desk.service/s/hub-x\n', `${cpuMax(200)}\n`), null);
});

test('a session that never reached the capped group is reported', () => {
  assert.match(why('0::/system.slice/pi-desk.service/supervisor\n'), /supervisor, outside/);
  assert.match(why('0::/system.slice/pi-desk.service/sneaky/hub-x\n'), /outside/);
  assert.match(why(''), /no cgroup/);
});

test('a missing or different cap is reported', () => {
  const cg = '0::/system.slice/pi-desk.service/s/hub-x\n';
  assert.match(why(cg, 'max 100000\n'), /max 100000/);
  assert.match(why(cg, failed('ENOENT')), /cannot be read/);
});

test('a session that has already exited is not reported, one that cannot be read is', () => {
  assert.equal(why(failed('ENOENT')), null);
  assert.equal(why(failed('ESRCH')), null);
  assert.match(why(failed('EACCES')), /cannot be read/);
});
