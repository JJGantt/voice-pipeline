// The idle reaper: which sessions it parks, and which it must never close.
import { PROJECTS } from './tmpProjects.js';
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const { reapIdle } = await import('../src/idle.js');

const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
beforeEach((t) => { for (const k of ['log', 'warn']) t.mock.method(console, k, () => {}); });

const TOOL = "/bin/zsh -c source /Users/j/.claude/shell-snapshots/snapshot-zsh-1-a.sh && eval 'sleep 9'";

/** A session idle for `idle` minutes. `under` is the parent of its process; `children` run under it. */
function setup({ idle = 45, row = {}, proc = {}, under = 'tmux -u -S desk.sock', children = [], prompts = [], now = {}, bg = {}, ...io } = {}) {
  const claudeId = randomUUID();
  const file = path.join(PROJECTS, `${claudeId}.jsonl`);
  fs.writeFileSync(file, [...prompts.map((p) => ({ type: 'user', promptSource: 'typed', timestamp: ago(60), message: { content: p } })), { type: 'x' }]
    .map((r) => JSON.stringify(r) + '\n').join(''));
  const bytes = fs.statSync(file).size;
  const p = { pid: 100, busy: false, waiting: null, shell: false, ...proc };
  const r = { id: `mac-${claudeId.slice(0, 8)}`, status: 'resident', origin: 'dispatched', agent: 'claude', tty: '/dev/ttys9', started: ago(600),
              active_at: ago(idle), claude_session_id: claudeId, transcript_path: file, mirror_offset: bytes, ...row };
  const db = { status: 'resident' };
  const closed = [];
  const deps = {
    ps: async () => [`50 1 ${under}`, '100 50 claude --model opus', ...children.map((c, i) => `${200 + i} 100 ${c}`)].join('\n'),
    backgroundOf: async () => ({ bg_agents: null, bg_shell: !!p.shell, bg_shells: null, ...bg }),
    sessionOf: () => ({ ...p, ...now }), codexSessionOf: () => ({ ...p, ...now }),
    closeTabForTty: async (tty) => { closed.push(tty); },
    patchDeskSession: async (id, x) => { Object.assign(db, x); },
    patchDeskSessionIf: async (id, s, x) => { if (db.status !== s) return []; Object.assign(db, x); return [db]; },
    ...io,
  };
  return { row: r, file, db, closed, deps, reap: () => reapIdle(r, p, bytes, deps) };
}

async function kept(opts) {
  const s = setup(opts);
  assert.equal(await s.reap(), false);
  assert.deepEqual(s.closed, []);
  assert.equal(s.db.status, 'resident');
  return s;
}
async function parked(opts) {
  const s = setup(opts);
  assert.equal(await s.reap(), true);
  assert.deepEqual(s.closed, ['/dev/ttys9']);
  return s;
}

test('a background session idle past the limit is parked and can be resumed', async () => {
  const s = await parked();
  assert.equal(s.db.status, 'evicted');
  assert.equal(s.db.working, false);
  assert.equal(s.row.status, 'evicted');
});

test('one that never had a conversation is ended', async () => {
  assert.equal((await parked({ row: { claude_session_id: null } })).db.status, 'ended');
});

test('one idle for less than the limit is kept, counted from its own start after a resume', async () => {
  await kept({ idle: 20 });
  await kept({ idle: 600, row: { started: ago(5) } });
  await kept({ row: { active_at: null, started: null } });
});

test('a session in a turn, on a dialog, or in no recorded state is kept', async () => {
  await kept({ proc: { busy: true } });
  await kept({ proc: { busy: null, waiting: 'permission prompt' } });
  await kept({ proc: { busy: null } });
});

test('work still running under a session keeps it until it has been quiet for hours', async () => {
  for (const work of [{ children: [TOOL] }, { bg: { bg_agents: ['a review'] } }, { proc: { busy: null, shell: true } }]) {
    await kept(work);
    await parked({ ...work, idle: 7 * 60, row: { started: ago(900) } });
  }
});

test('Claude Code\'s own helpers under a session do not keep it', async () => {
  await parked({ children: ['/bin/sh -c git fsmonitor--daemon run', 'node mcp.js'] });
});

test('a conversation not fully mirrored is kept; a Codex one has no mirror to wait for', async () => {
  await kept({ row: { mirror_offset: 3 } });
  await parked({ row: { mirror_offset: 0, agent: 'codex' } });
});

test('a session that got busy after the tick read it is kept', async () => {
  await kept({ now: { busy: true } });
  await kept({ now: { busy: null, waiting: 'permission prompt' } });
  await kept({ now: { busy: null, shell: true } });
  await kept({ row: { agent: 'codex' }, now: { busy: true } });
  const grew = setup();
  grew.deps.backgroundOf = async () => { fs.appendFileSync(grew.file, '{"type":"user"}\n'); return {}; };
  assert.equal(await grew.reap(), false);
  assert.deepEqual(grew.closed, []);
});

test('a process list that cannot be read parks nothing', async () => {
  let calls = 0;
  await kept({ ps: async () => { throw new Error('timeout'); }, prompts: ['typed here'] });
  // The parent was readable, the tool shells were not.
  await kept({ ps: async () => { if (calls++) throw new Error('timeout'); return '50 1 tmux -u\n100 50 claude'; } });
});

test('a session on the Mac\'s screen that he opened or typed into is never parked', async () => {
  const under = '-zsh';
  await kept({ under, row: { origin: 'adopted' } });
  await kept({ under, row: { touched_at: ago(500) } });
  const s = await kept({ under, prompts: ['words from the keyboard'] });
  assert.ok(s.db.touched_at);
  s.row.touched_at = null;   // the row as a caller read it before that write
  assert.equal(await s.reap(), false);
});

test('an incident he types into at the Mac goes on his own session list; any other session is not marked', async () => {
  const inc = await kept({ under: '-zsh', prompts: ['words from the keyboard'], row: { label: 'Incident: mac/x: broke' } });
  assert.ok(inc.db.surfaced_at);
  const own = await kept({ under: '-zsh', prompts: ['words from the keyboard'], row: { label: 'Add bagels' } });
  assert.equal(own.db.surfaced_at, undefined);
});

test('a session on the screen that only ever got words sent by this process is parked', async () => {
  await parked({ under: '-zsh', prompts: ['do the job\nin detail'], row: { remote_inputs: ['do the job'] } });
});

test('a background session has no keyboard, so its row being marked touched or adopted does not keep it', async () => {
  await parked({ row: { touched_at: ago(500), origin: 'adopted' } });
});

test('a session handed to another machine while it was being closed stays transferred', async () => {
  const s = setup();
  s.deps.closeTabForTty = async () => { s.db.status = 'transferred'; };
  await s.reap();
  assert.equal(s.db.status, 'transferred');
});

test('a row with no process, or no longer running here, is left alone', async () => {
  const s = setup();
  assert.equal(await reapIdle(s.row, null, 0, s.deps), false);
  assert.equal(await reapIdle({ ...s.row, status: 'evicted' }, { pid: 100, busy: false }, 0, s.deps), false);
  assert.deepEqual(s.closed, []);
});

test('a tab that would not close leaves the row resident, for the next tick', async () => {
  const s = setup({ closeTabForTty: async () => { throw new Error('osascript'); } });
  await assert.rejects(s.reap());
  assert.equal(s.db.status, 'resident');
});
