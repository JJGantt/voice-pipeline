import test from 'node:test';
import assert from 'node:assert/strict';
import { firstHeldRollout } from '../src/codex.js';

const own = '/u/.codex/sessions/2026/12/05/rollout-2026-12-05T14-46-28-01a247be-608a-7c11-b18e-4e12c7d5e870.jsonl';
const child = '/u/.codex/sessions/2026/12/06/rollout-2026-12-06T10-29-43-01a24bf9-ac8f-7a52-aa10-559537e46f96.jsonl';

test("a session is bound to its own process's rollout, not one a codex exec child under it holds", () => {
  // lsof lists pids in its own order; the child comes first here.
  const out = ['p311', 'fcwd', 'n/tmp', 'f12', `n${child}`, 'p83042', 'fcwd', 'n/repo', 'f9', `n${own}`, ''].join('\n');
  assert.equal(firstHeldRollout(out, [83042, 83339, 99663, 99664, 311]), own);
});

test('a rollout held only by a descendant is still found, and none at all is null', () => {
  const out = ['p83042', 'fcwd', 'n/repo', 'p311', 'f12', `n${child}`].join('\n');
  assert.equal(firstHeldRollout(out, [83042, 311]), child);
  assert.equal(firstHeldRollout('p83042\nfcwd\nn/repo\n', [83042]), null);
  assert.equal(firstHeldRollout('', [83042]), null);
});
