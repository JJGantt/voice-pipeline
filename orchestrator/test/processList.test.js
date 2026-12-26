// The reconcile tick closes a row whose process has exited, and only then: a process list that could not be
// read (ps past its timeout on an overloaded Mac) leaves every row as it is.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ps-'));
process.env.CLAUDE_SESSIONS_DIR = path.join(dir, 'sessions');
process.env.SUPABASE_URL = 'http://supabase.invalid';
process.env.SUPABASE_KEY = 'test';
process.env.PATH = `${dir}:${process.env.PATH}`;
after(() => fs.rmSync(dir, { recursive: true, force: true }));

const ps = (body) => fs.writeFileSync(path.join(dir, 'ps'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
const { claudeProcesses, liveClaudeSessions } = await import('../src/discover.js');
const { liveCodexSessions } = await import('../src/codex.js');
const { tick } = await import('../src/deskSessions.js');

const row = (id, agent) => ({ id, worker: 'desk', status: 'resident', agent, origin: 'adopted', pid: 999999, tty: '/dev/ttys099',
  started: '2026-12-01T00:00:00Z', last_seen: new Date().toISOString(), claude_session_id: `${id}-conversation`, working: false });

/** One tick over a Claude and a Codex row, with the database stubbed: the status each row was written. */
async function statuses() {
  const wrote = {};
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = decodeURIComponent(String(url));
    if (init.method === 'PATCH') {
      const id = u.match(/id=eq\.([\w-]+)/)?.[1], s = JSON.parse(init.body).status;
      if (id && s) wrote[id] = s;
    }
    const rows = !init.method && u.includes('worker=eq.desk') ? [row('mac-a', 'claude'), row('mac-c', 'codex')] : [];
    return new Response(JSON.stringify(rows), { status: 200 });
  };
  try { await tick(); } finally { globalThis.fetch = real; }
  return wrote;
}

test('a failed ps answers null, not an empty list', async () => {
  ps('exit 1');
  assert.equal(await claudeProcesses(), null);
  assert.equal(liveCodexSessions(), null);
  assert.deepEqual(await liveClaudeSessions(), []);
});

test('a tick whose process list failed closes no session', async () => {
  ps('exit 1');
  assert.deepEqual(await statuses(), {});
});

test('a tick that read the list closes the sessions whose process is not on it', async () => {
  ps('exit 0');
  assert.deepEqual(await statuses(), { 'mac-a': 'evicted', 'mac-c': 'evicted' });
});
