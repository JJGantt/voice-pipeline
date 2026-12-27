// What admission reserves for the sessions already running, on a machine with and without cgroups.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { treeMb, growthMb } from '../usage.js';

function fakeProc(procs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-'));
  for (const { pid, ppid, mb, comm = 'node' } of procs) {
    fs.mkdirSync(path.join(dir, String(pid)));
    fs.writeFileSync(path.join(dir, String(pid), 'stat'), `${pid} (${comm}) S ${ppid} 1 1 0`);
    if (mb != null) fs.writeFileSync(path.join(dir, String(pid), 'smaps_rollup'), `Rss: 999999 kB\nPss:    ${mb * 1024} kB\n`);
  }
  fs.writeFileSync(path.join(dir, 'meminfo'), '');
  return dir;
}

test('a session holds its whole process tree, and nothing of its neighbours', () => {
  const dir = fakeProc([
    { pid: 10, ppid: 1, mb: 200, comm: 'claude' }, { pid: 11, ppid: 10, mb: 40, comm: 'tmux: a) b' },
    { pid: 12, ppid: 11, mb: 60 }, { pid: 20, ppid: 1, mb: 500 }, { pid: 13, ppid: 10 },   // 13 exited
  ]);
  assert.equal(treeMb(10, dir), 300);
  assert.equal(treeMb(99, dir), 0);
  assert.equal(treeMb(null, dir), 0);
  fs.rmSync(dir, { recursive: true });
});

test('without cgroups, room is reserved only for what each session has left to grow', () => {
  const three = [{ name: 'a', pid: 1 }, { name: 'b', pid: 2 }, { name: 'c', pid: 3 }];
  assert.equal(growthMb(three, 800, () => null, () => 350), 1350);
  assert.equal(growthMb(three, 800, () => null, () => 900), 0);   // over budget never frees room for others
});

test('a cgroup reading is used when there is one, zero included', () => {
  assert.equal(growthMb([{ name: 'a', pid: 1 }], 800, () => 575, () => assert.fail('tree read')), 225);
  assert.equal(growthMb([{ name: 'a', pid: 1 }], 800, () => 0, () => assert.fail('tree read')), 800);
});
