import test from 'node:test';
import assert from 'node:assert/strict';
import { dueMove, movedMarker, movedNote } from '../src/movednote.js';

test('the marker and the note name the machines the session actually moved between', () => {
  assert.equal(movedMarker('fly'), '[Moved from Fly]');
  assert.equal(movedMarker('pi'), '[Moved from the Pi]');
  assert.equal(movedMarker(undefined), '[Moved from another machine]');
  const note = movedNote({ why: 'it moved itself there', from: 'fly', to: 'mac', how: 'self', home: '/Users/x' });
  assert.match(note, /running on the Fly session machine and has just been moved to the Mac/);
  assert.match(note, /It moved itself/);
  assert.match(note, /"\[Moved from Fly\]"/);
  assert.doesNotMatch(note, /Raspberry Pi|\{/);
  assert.match(movedNote({ why: 'w', from: 'pi', to: 'fly', how: 'mid_turn' }), /this is the Fly session machine/);
});

test('a self-move is due once the turn it was asked in has replied and the process is idle', () => {
  const at = '2026-12-03T07:14:50.000Z';
  const row = { status: 'resident', move_after_turn: { to: 'mac', at } };
  const after = { replyAt: '2026-12-03T07:14:58.000Z' };
  assert.deepEqual(dueMove(row, after, false), row.move_after_turn);
  assert.equal(dueMove(row, after, true), null, 'mid-turn again');
  assert.equal(dueMove(row, { replyAt: '2026-12-03T07:14:40.000Z' }, false), null, 'the reply before the ask');
  assert.equal(dueMove(row, {}, false), null, 'no reply yet');
  assert.equal(dueMove({ ...row, status: 'transferred' }, after, false), null, 'already moved');
  assert.equal(dueMove({ ...row, move_after_turn: { to: 'moon', at } }, after, false), null);
  assert.equal(dueMove({ status: 'resident' }, after, false), null);
});
