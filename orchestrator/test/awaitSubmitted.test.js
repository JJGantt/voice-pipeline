import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { awaitSubmitted, DELIVER_CONFIRM_MS } from '../src/handoff.js';

const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'submitted-'));
  const file = path.join(dir, 't.jsonl');
  fs.writeFileSync(file, '{"type":"assistant"}\n');
  return file;
};
const record = (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n';

test('a record written after the keys, inside the bound, counts as submitted', async () => {
  const file = tmp();
  const from = fs.statSync(file).size;
  setTimeout(() => fs.appendFileSync(file, record('photos over "christmas"\nsecond line')), 300);
  assert.equal(await awaitSubmitted(file, from, 'photos over "christmas"\nsecond line', 3000), true);
});

test('a record that never comes is not submitted once the bound passes', async () => {
  const file = tmp();
  const from = fs.statSync(file).size;
  fs.appendFileSync(file, record('something else'));
  assert.equal(await awaitSubmitted(file, from, 'my words', 400), false);
});

test('text already in the transcript before the keys does not count', async () => {
  const file = tmp();
  fs.appendFileSync(file, record('my words'));
  assert.equal(await awaitSubmitted(file, fs.statSync(file).size, 'my words', 300), false);
});

test("the Mac's bound covers the slow records seen and stays under the hub's 20 s verdict wait", () => {
  assert.ok(DELIVER_CONFIRM_MS > 10600, 'records have come 10.6 s after the keys on a starved Mac');
  assert.ok(DELIVER_CONFIRM_MS < 20000, 'the hub and data-layer fail over after 20 s of silence');
});

const queueOp = (o) => JSON.stringify({ type: 'queue-operation', operation: 'enqueue', ...o }) + '\n';

test('a typed message queued behind a turn without its text counts as submitted', async () => {
  const file = tmp();
  const from = fs.statSync(file).size;
  setTimeout(() => fs.appendFileSync(file, queueOp({})), 100);
  assert.equal(await awaitSubmitted(file, from, 'my words', 3000, { queued: true }), true);
});

test('a queued background-task notice, or a dequeue, is not the typed message', async () => {
  const file = tmp();
  const from = fs.statSync(file).size;
  fs.appendFileSync(file, queueOp({ content: '<task-notification>done</task-notification>' }) + queueOp({ operation: 'dequeue' }));
  assert.equal(await awaitSubmitted(file, from, 'my words', 300, { queued: true }), false);
});

test('a text-free enqueue is no receipt for anything but a typed message', async () => {
  const file = tmp();
  const from = fs.statSync(file).size;
  fs.appendFileSync(file, queueOp({}));
  assert.equal(await awaitSubmitted(file, from, 'New name', 300), false);
});

test("the session's own words and a tool's output do not confirm a short follow-up", async () => {
  const file = tmp();
  const from = fs.statSync(file).size;
  fs.appendFileSync(file, JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'yes, that works' }] } }) + '\n');
  fs.appendFileSync(file, JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', content: 'yes' }] } }) + '\n');
  assert.equal(await awaitSubmitted(file, from, 'yes', 300), false);
});

test('a typed record, a text block and a queued message each confirm it', async () => {
  for (const rec of [
    { type: 'user', message: { role: 'user', content: 'yes' } },
    { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'yes' }] } },
    { type: 'queue-operation', operation: 'enqueue', content: 'yes' },
  ]) {
    const file = tmp();
    const from = fs.statSync(file).size;
    fs.appendFileSync(file, JSON.stringify(rec) + '\n');
    assert.equal(await awaitSubmitted(file, from, 'yes', 300), true, JSON.stringify(rec));
  }
});
