import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeArrivals, evacuationOrder, HOLD_MS } from '../arriving.js';
import { pickEviction } from '../sessions.js';

function at(start = 1_800_000_000_000) {
  const clock = { t: start };
  return { clock, a: makeArrivals(() => clock.t), iso: () => new Date(clock.t).toISOString() };
}
// What residentsNow makes of a row, as admission sees it.
const resident = (a, name, row = {}, lastActivity = 0) =>
  ({ name, working: row.working === true || a.holdsWords(name, row.reply_at), lastActivity });

test('a session launched with words is not parked for the next arrival before it answers them', () => {
  const { a, clock } = at();
  a.launched('hub-cut-off', true);
  clock.t += 20_000;   // its row still reads working: false
  assert.equal(pickEviction([resident(a, 'hub-cut-off')]), null);
  assert.equal(pickEviction([resident(a, 'hub-cut-off'), resident(a, 'hub-idle', {}, 5)]).name, 'hub-idle');
});

test('one resumed with no words may be parked at once', () => {
  const { a } = at();
  a.launched('hub-idle', false);
  assert.equal(pickEviction([resident(a, 'hub-idle')]).name, 'hub-idle');
});

test('the hold ends with the reply, not with a reply from before the launch', () => {
  const { a, clock, iso } = at();
  const before = iso();
  clock.t += 1000;
  a.launched('hub-x', true);
  clock.t += 1000;
  assert.equal(a.holdsWords('hub-x', before), true);
  assert.equal(a.holdsWords('hub-x', iso()), false);
});

test('the hold is bounded, and outlasts the report of a launch that never came up', () => {
  const { a, clock } = at();
  a.launched('hub-x', true);
  clock.t += 90_000;
  assert.equal(a.holdsWords('hub-x'), true);
  clock.t += HOLD_MS;
  assert.equal(a.holdsWords('hub-x'), false);
});

test('a session parked on purpose is told apart from one that never came up, until it is launched again', () => {
  const { a } = at();
  a.launched('hub-x', false);
  a.launched('hub-failed', true);
  a.parked('hub-x');
  assert.equal(a.wasParked('hub-x'), true);
  assert.equal(a.wasParked('hub-failed'), false);
  a.launched('hub-x', true);
  assert.equal(a.wasParked('hub-x'), false);
});

test('an evacuation takes idle sessions first and the ones cut off mid-turn last, each in order', () => {
  const rows = [{ id: 'busy1', working: true }, { id: 'idle1', working: false }, { id: 'busy2', working: true }, { id: 'idle2', working: null }];
  assert.deepEqual(evacuationOrder(rows).map((r) => r.id), ['idle1', 'idle2', 'busy1', 'busy2']);
  assert.equal(rows[0].id, 'busy1');
  assert.deepEqual(evacuationOrder(null), []);
});
