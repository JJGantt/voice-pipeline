import { test } from 'node:test';
import assert from 'node:assert/strict';
import { takeCopies } from '../src/copies.js';

const table = (rows) => ({ rows, tag: 't', log: { warn() {}, error() {} },
  patchIf: async (id, was, p) => { const r = rows.find((x) => x.id === id); if (r.status !== was) return []; Object.assign(r, p); return [r]; } });

test('copies elsewhere read as moved, and as resident again when the resume never launched', async () => {
  const t = table([{ id: 'a', worker: 'desk', status: 'resident' }]);
  const giveBack = await takeCopies([{ ...t.rows[0] }], t);
  assert.equal(t.rows[0].status, 'transferred');
  await giveBack();
  assert.equal(t.rows[0].status, 'resident');
});

test('a copy that closed since it was read is neither marked nor given back', async () => {
  const t = table([{ id: 'a', worker: 'desk', status: 'evicted' }]);
  const giveBack = await takeCopies([{ id: 'a', worker: 'desk', status: 'resident' }], t);
  await giveBack();
  assert.equal(t.rows[0].status, 'evicted');
});
