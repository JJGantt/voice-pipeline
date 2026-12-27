// When the Fly session host says its CPU is being withheld.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createStealWatch, parseSteal } from '../cpusteal.js';

/** Feeds one reading per 30 s beat; each step is the share of that beat's time withheld. */
function rig() {
  let t = 0, steal = 0, total = 0, broken = null;
  const lines = { warn: [], error: [], log: [] };
  const log = Object.fromEntries(Object.keys(lines).map((k) => [k, (...a) => lines[k].push(a.join(' '))]));
  const sample = createStealWatch({ now: () => t, log, read: () => {
    if (broken) throw new Error(broken);
    return `cpu  ${total - steal} 0 0 0 0 0 0 ${steal} 50 0\ncpu0 1 1 1 1 1 1 1 1\n`;
  } });
  return { lines, breakWith: (m) => { broken = m; }, run(beats, share) {
    let r; for (let i = 0; i < beats; i++) { t += 30e3; total += 6000; steal += 6000 * share; r = sample({ sessions: 4 }); } return r;
  } };
}

test('steal and total come from the first line, guest time not counted twice', () => {
  assert.deepEqual(parseSteal('cpu  10 1 2 100 3 0 1 40 9 9\ncpu0 1 2'), { steal: 40, total: 157 });
  assert.equal(parseSteal('intr 5'), null);
});

test('a throttled machine is reported once, and again only after it recovered', () => {
  const r = rig();
  assert.equal(r.run(40, 0.9), 90);
  assert.equal(r.lines.warn.length, 1);
  assert.match(r.lines.warn[0], /withheld \d+% .*4 sessions/);
  r.run(20, 0.15);                         // eased, not over: the same episode
  r.run(20, 0.9);
  assert.equal(r.lines.warn.length, 1);
  assert.equal(r.run(20, 0), 0);
  assert.equal(r.lines.log.length, 1);
  r.run(20, 0.9);
  assert.equal(r.lines.warn.length, 2);
});

test('ordinary load, a short spike and the first minutes say nothing', () => {
  const r = rig();
  assert.equal(r.run(5, 0.9), null);       // under a window of readings
  const q = rig();
  q.run(20, 0.01); q.run(2, 0.9); q.run(20, 0.01);
  assert.equal(r.lines.warn.length + q.lines.warn.length, 0);
});

test('an unreadable /proc/stat is an error, once', () => {
  const r = rig();
  r.breakWith('EACCES');
  assert.equal(r.run(5, 0), null);
  assert.deepEqual(r.lines.error, ['[cpusteal] reading /proc/stat: EACCES']);
});
