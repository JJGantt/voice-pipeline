import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'records-'));
process.env.CLAUDE_SESSIONS_DIR = dir;
const { sessionOf } = await import('../src/discover.js');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

const put = (pid, record) => fs.writeFileSync(path.join(dir, `${pid}.json`), JSON.stringify(record));

test('a record in the known form is read and nothing is reported', (t) => {
  const error = t.mock.method(console, 'error', () => {});
  for (const [pid, status, busy] of [[1, 'busy', true], [2, 'idle', false], [3, 'waiting', null], [4, 'shell', null], [5, undefined, null]]) {
    put(pid, { sessionId: 'a', cwd: '/x', status });
    assert.equal(sessionOf(pid).busy, busy);
  }
  assert.equal(sessionOf(99), null, 'no record');
  assert.equal(error.mock.callCount(), 0);
});

test('a record that no longer names its session, or a status never seen, is reported once per process', (t) => {
  const error = t.mock.method(console, 'error', () => {});
  put(11, { session: 'a', cwd: '/x', status: 'idle' });
  assert.equal(sessionOf(11), null);
  assert.equal(sessionOf(11), null);
  put(12, { sessionId: 'a', cwd: '/x', status: 'thinking' });
  assert.equal(sessionOf(12).busy, null);
  const said = error.mock.calls.map((c) => c.arguments[0]);
  assert.equal(said.length, 2);
  assert.match(said[0], /no sessionId/);
  assert.match(said[1], /unknown status "thinking"/);
});
