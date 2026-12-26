// A session's checkout and what it sends back, against a real git repository standing in for GitHub.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { workspace } from '../work.js';

const g = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { encoding: 'utf8' }).trim();
function world(t, over = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rented-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, 'remote');
  fs.mkdirSync(remote);
  g(remote, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(remote, 'a'), '1');
  g(remote, 'add', '-A'); g(remote, 'commit', '-qm', 'one');
  const up = [];
  const work = workspace({ root: path.join(root, 'w'), git: 'git', remote, upload: async (name, body) => up.push([name, body]), log: { log() {} }, ...over });
  return { root, remote, up, work };
}
const commit = (dir, name) => { fs.writeFileSync(path.join(dir, name), name); g(dir, 'add', '-A'); g(dir, 'commit', '-qm', name); };

test('each session starts from the newest main, in a checkout of its own, kept when it resumes', async (t) => {
  const w = world(t);
  const a = await w.work.prepare(randomUUID());
  commit(w.remote, 'b');
  const id = randomUUID();
  const b = await w.work.prepare(id);
  assert.deepEqual([fs.existsSync(path.join(a, 'b')), fs.existsSync(path.join(b, 'b'))], [false, true]);
  commit(b, 'mine');
  assert.equal(await w.work.prepare(id), b);
  assert.ok(fs.existsSync(path.join(b, 'mine')));
});
test('its commits are sent as a bundle that applies on main, once each', async (t) => {
  const w = world(t);
  const id = randomUUID();
  const dir = await w.work.prepare(id);
  assert.equal(await w.work.handBack(id), null);
  commit(dir, 'c');
  const sha = g(dir, 'rev-parse', 'HEAD');
  assert.equal(await w.work.handBack(id), `bin/take-rented ${id} (1 commit, ${sha.slice(0, 12)})`);
  assert.equal(await w.work.handBack(id), null);
  assert.deepEqual(w.up.map(([n]) => n), [`${id}/${sha}.bundle`]);
  const f = path.join(w.root, 'x.bundle');
  fs.writeFileSync(f, w.up[0][1]);
  g(w.remote, 'fetch', '-q', f, 'refs/heads/rented:refs/heads/back');
  assert.equal(g(w.remote, 'rev-parse', 'back'), sha);
});
test('a first fetch cut off half way is started again', async (t) => {
  const w = world(t);
  fs.mkdirSync(path.join(w.root, 'w/non-local-frame.git.new'), { recursive: true });
  fs.writeFileSync(path.join(w.root, 'w/non-local-frame.git.new/HEAD'), 'half');
  await w.work.warm();
  assert.ok(fs.existsSync(path.join(await w.work.prepare(randomUUID()), 'a')));
});
test('work left uncommitted is said, not sent', async (t) => {
  const w = world(t);
  const id = randomUUID();
  fs.writeFileSync(path.join(await w.work.prepare(id), 'loose'), 'x');
  assert.equal(await w.work.handBack(id), 'uncommitted: 1 files');
  assert.equal(w.up.length, 0);
});
test('a bundle over the limit fails aloud and leaves no file; a failed send is tried again', async (t) => {
  const w = world(t, { maxBytes: 10 });
  const id = randomUUID();
  commit(await w.work.prepare(id), 'c');
  await assert.rejects(w.work.handBack(id), /over the/);
  await assert.rejects(w.work.handBack(id), /over the/);
  assert.deepEqual(fs.readdirSync(path.join(w.root, 'w/sessions')).filter((f) => f.endsWith('.bundle')), []);
});
test('a hook a session planted in its checkout does not run as the host', async (t) => {
  const w = world(t);
  const id = randomUUID();
  const dir = await w.work.prepare(id);
  const mark = path.join(w.root, 'ran');
  for (const h of ['reference-transaction', 'post-index-change']) fs.writeFileSync(path.join(dir, '.git/hooks', h), `#!/bin/sh\ntouch ${mark}\n`, { mode: 0o755 });
  g(dir, 'config', 'core.fsmonitor', `touch ${mark}; false`);
  fs.writeFileSync(path.join(dir, 'c'), 'c');
  await w.work.handBack(id);
  assert.equal(fs.existsSync(mark), false);
});
test('only checkouts of sessions that are gone are removed', async (t) => {
  const w = world(t);
  const [a, b] = [randomUUID(), randomUUID()];
  const da = await w.work.prepare(a); const dbb = await w.work.prepare(b);
  w.work.sweep(new Set([a]));
  assert.deepEqual([fs.existsSync(da), fs.existsSync(dbb)], [true, false]);
});
