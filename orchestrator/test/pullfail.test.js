import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pullFailure } from '../src/pullfail.js';

test('a dirty checkout names the files that blocked the pull', () => {
  const stderr = 'error: Your local changes to the following files would be overwritten by merge:\n'
    + '\tWATCHLIST.md\n\tresponder/README.md\nPlease commit your changes or stash them before you merge.\nAborting\n';
  const msg = pullFailure({ stderr });
  assert.match(msg, /^error: Your local changes/);
  assert.match(msg, /WATCHLIST\.md responder\/README\.md/);
  assert.doesNotMatch(msg, /\n|\t/);
});

test('falls back to the message when there is no stderr', () => {
  assert.equal(pullFailure(new Error('Command failed: git pull')), 'Command failed: git pull');
});

test('a long message is capped', () => {
  const msg = pullFailure({ stderr: 'x'.repeat(2000) }, 100);
  assert.equal(msg.length, 100);
  assert.ok(msg.endsWith('…'));
});

import { dropUpstreamDuplicates } from '../src/pullfail.js';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const exec = promisify(execFile);

// An origin, and a clone of it with one commit pushed.
function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pullfail-'));
  const git = (cwd, ...a) => execFileSync('git', ['-C', cwd, '-c', 'user.name=t', '-c', 'user.email=t@t', ...a]).toString();
  const origin = path.join(root, 'origin.git');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
  const clone = path.join(root, 'clone');
  execFileSync('git', ['clone', '-q', origin, clone]);
  fs.writeFileSync(path.join(clone, 'a'), '1\n');
  git(clone, 'add', 'a'); git(clone, 'commit', '-qm', 'base'); git(clone, 'push', '-q', 'origin', 'main');
  const side = path.join(root, 'side');
  return { clone, side, git };
}

test('a branch whose commits were pushed as cherry-picked copies is moved to upstream, keeping the dirty tree', async () => {
  const { clone, side, git } = setup();
  fs.writeFileSync(path.join(clone, 'b'), 'x\n');
  git(clone, 'add', 'b'); git(clone, 'commit', '-qm', 'feature');
  git(clone, 'worktree', 'add', '-q', '--detach', side, 'origin/main');
  // The copy is made seconds later, so it gets its own hash, as a real cherry-pick does.
  execFileSync('git', ['-C', side, '-c', 'user.name=t', '-c', 'user.email=t@t', 'cherry-pick', 'main'],
    { env: { ...process.env, GIT_COMMITTER_DATE: '2030-01-01T00:00:00Z' } });
  git(side, 'push', '-q', 'origin', 'HEAD:main');
  git(clone, 'fetch', '-q');
  assert.notEqual(git(clone, 'rev-parse', 'HEAD'), git(clone, 'rev-parse', 'origin/main'));
  fs.writeFileSync(path.join(clone, 'a'), 'dirty\n');
  assert.equal(await dropUpstreamDuplicates(clone, exec), 1);
  assert.equal(git(clone, 'rev-parse', 'HEAD'), git(clone, 'rev-parse', 'origin/main'));
  assert.equal(fs.readFileSync(path.join(clone, 'a'), 'utf8'), 'dirty\n');
});

test('a branch with a commit of its own is left alone', async () => {
  const { clone, side, git } = setup();
  fs.writeFileSync(path.join(clone, 'c'), 'mine\n');
  git(clone, 'add', 'c'); git(clone, 'commit', '-qm', 'unique');
  git(clone, 'worktree', 'add', '-q', '--detach', side, 'origin/main');
  fs.writeFileSync(path.join(side, 'd'), 'theirs\n');
  git(side, 'add', 'd'); git(side, 'commit', '-qm', 'theirs'); git(side, 'push', '-q', 'origin', 'HEAD:main');
  git(clone, 'fetch', '-q');
  const before = git(clone, 'rev-parse', 'HEAD');
  assert.equal(await dropUpstreamDuplicates(clone, exec), 0);
  assert.equal(git(clone, 'rev-parse', 'HEAD'), before);
});

import { syncCheckout } from '../src/pullfail.js';

test('a checkout behind its upstream is fast-forwarded even when FETCH_HEAD lists two branches for merge', async () => {
  const { clone, side, git } = setup();
  git(clone, 'worktree', 'add', '-q', '--detach', side, 'origin/main');
  fs.writeFileSync(path.join(side, 'e'), 'new\n');
  git(side, 'add', 'e'); git(side, 'commit', '-qm', 'upstream'); git(side, 'push', '-q', 'origin', 'HEAD:main');
  // What two interleaved fetches leave behind: pull --ff-only dies on this.
  const head = git(clone, 'rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(clone, '.git', 'FETCH_HEAD'), `${head}\t\tbranch 'main' of x\n${head}\t\tbranch 'main' of x\n`);
  await syncCheckout(clone, exec);
  assert.equal(git(clone, 'rev-parse', 'HEAD'), git(clone, 'rev-parse', 'origin/main'));
  assert.ok(fs.existsSync(path.join(clone, 'e')));
});

test('a checkout that has diverged from its upstream is refused, not merged', async () => {
  const { clone, side, git } = setup();
  git(clone, 'worktree', 'add', '-q', '--detach', side, 'origin/main');
  fs.writeFileSync(path.join(side, 'f'), 'theirs\n');
  git(side, 'add', 'f'); git(side, 'commit', '-qm', 'theirs'); git(side, 'push', '-q', 'origin', 'HEAD:main');
  fs.writeFileSync(path.join(clone, 'g'), 'mine\n');
  git(clone, 'add', 'g'); git(clone, 'commit', '-qm', 'mine');
  const before = git(clone, 'rev-parse', 'HEAD');
  await assert.rejects(syncCheckout(clone, exec));
  assert.equal(git(clone, 'rev-parse', 'HEAD'), before);
});
