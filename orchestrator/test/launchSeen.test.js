import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tellFirstTurn } from '../src/deskSessions.js';

// A resumed session that answers and exits inside the launch check's window must still count as started:
// its first turn, seen by the transcript watch, is what tells the check (applescript.js noteStarted).
const hooks = (log) => [
  (id, tail) => { log.push(['end', id, tail]); return 'ended'; },
  (id, at) => { log.push(['start', id, at]); return 'started'; },
  'reported', 'append'];

test('a turn start tells the launch once, before the hook runs, and the hook still runs', () => {
  const log = [];
  const [end, start, ...rest] = tellFirstTurn(hooks(log), () => log.push(['seen']));
  assert.equal(start('s', 't1'), 'started');
  assert.equal(end('s', { lastReply: 'x' }), 'ended');
  start('s', 't2');
  assert.deepEqual(log, [['seen'], ['start', 's', 't1'], ['end', 's', { lastReply: 'x' }], ['start', 's', 't2']]);
  assert.deepEqual(rest, ['reported', 'append']);
});

test('a turn end with no turn start seen (the watch attached late) also tells it', () => {
  let seen = 0;
  const [end] = tellFirstTurn(hooks([]), () => { seen += 1; });
  end('s', {}); end('s', {});
  assert.equal(seen, 1);
});
