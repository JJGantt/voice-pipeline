import { test } from 'node:test';
import assert from 'node:assert/strict';
import { comingUp } from '../src/deskSessions.js';
import { reportUnbound } from '../src/unbound.js';

const row = { tty: '/dev/ttys030', started: '2026-12-13T22:39:45.170Z' };
const at = (iso) => new Date(iso).getTime();

test('comingUp: a claude on the row\'s tab that started with it, record not yet written, keeps the row', () => {
  assert.equal(comingUp(row, [{ pid: 31300, tty: '/dev/ttys030', startedAt: at('2026-12-13T22:39:44Z') }]), true);
});

test('comingUp: nothing starting, or only on another tab, lets the row end', () => {
  assert.equal(comingUp(row, []), false);
  assert.equal(comingUp(row, undefined), false);
  assert.equal(comingUp(row, [{ pid: 1, tty: '/dev/ttys031', startedAt: at('2026-12-13T22:39:44Z') }]), false);
});

test('comingUp: a later claude in the same tab is not this row\'s process', () => {
  assert.equal(comingUp(row, [{ pid: 2, tty: '/dev/ttys030', startedAt: at('2026-12-13T22:50:00Z') }]), false);
});

/** Runs reportUnbound with stubs, capturing what it logs at each level. */
async function run({ tabs, found }) {
  const said = { log: [], warn: [], error: [] };
  const orig = { log: console.log, warn: console.warn, error: console.error };
  for (const k of Object.keys(said)) console[k] = (...a) => said[k].push(a.join(' '));
  let bound = null;
  const seq = [...tabs];
  try {
    await reportUnbound('claude', '/dev/ttys030', 'mac-a2c1a512', {
      onTab: async () => (seq.length > 1 ? seq.shift() : seq[0]),
      screen: async () => 'line one\nline two',
      look: async () => found,
      bind: async (s) => { bound = s; },
      startedAt: Date.now() - 200000, slowMs: 1,
    });
  } finally { Object.assign(console, orig); }
  return { said, bound };
}

test('reportUnbound: nothing on the tab is a plain line (checkLaunch reports it)', async () => {
  const { said, bound } = await run({ tabs: ['zsh'], found: null });
  assert.equal(said.error.length, 0); assert.equal(said.warn.length, 0); assert.equal(bound, null);
});

test('reportUnbound: a slow start that comes up is bound and counted as an occurrence, not an error', async () => {
  const s = { pid: 31300, claudeId: '5a325ec5', transcriptPath: '/t.jsonl' };
  const { said, bound } = await run({ tabs: ['/Users/x/.local/bin/claude --model opus'], found: s });
  assert.deepEqual(bound, s);
  assert.equal(said.error.length, 0);
  assert.match(said.warn[0], /came up slowly/);
});

test('reportUnbound: still on the tab and never up is an error carrying the screen', async () => {
  const { said, bound } = await run({ tabs: ['claude'], found: null });
  assert.equal(bound, null);
  assert.equal(said.error.length, 1);
  assert.match(said.error[0], /never opened a conversation; its screen:\nline one\nline two/);
});

test('reportUnbound: exits while being watched is a plain line', async () => {
  const { said } = await run({ tabs: ['claude', 'zsh'], found: null });
  assert.equal(said.error.length, 0);
  assert.match(said.log[0], /exited before opening a conversation/);
});
