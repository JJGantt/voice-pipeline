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
