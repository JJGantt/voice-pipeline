// A follow-up typed into a session that is still starting is lost, so typing waits for the launch prompt.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { noteLaunch, awaitLaunched } from '../src/handoff.js';

const record = (text) => JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n';
const transcript = (...texts) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'launched-')), 't.jsonl');
  if (texts.length) fs.writeFileSync(file, texts.map(record).join(''));
  return file;
};
const timed = async (p) => { const t = Date.now(); return [await p, Date.now() - t]; };

test('a resumed session is not ready until its launch prompt is recorded, though its transcript exists', async () => {
  const file = transcript('an earlier turn');
  noteLaunch('s1', 'get it from there\nplease', file);
  setTimeout(() => fs.appendFileSync(file, record('get it from there\nplease')), 300);
  const [ok, ms] = await timed(awaitLaunched('s1', file, 5000));
  assert.equal(ok, true);
  assert.ok(ms >= 250, `resolved after ${ms} ms, before the prompt was recorded`);
});

test('the same words from an earlier turn do not count as the launch prompt', async () => {
  const file = transcript('yes, do it');
  noteLaunch('s2', 'yes, do it', file);
  assert.equal(await awaitLaunched('s2', file, 300), false);
});

test('a fresh session is ready once its first prompt is recorded', async () => {
  const file = transcript();
  noteLaunch('s3', 'first words');
  setTimeout(() => fs.writeFileSync(file, record('first words')), 200);
  assert.equal(await awaitLaunched('s3', file, 5000), true);
});

test('nothing is waited for when the session was not launched here, had no prompt, or began on a slash command', async () => {
  const file = transcript('an earlier turn');
  noteLaunch('s5', null, file);
  noteLaunch('s6', '/compact', file);
  for (const id of ['s4', 's5', 's6']) {
    const [ok, ms] = await timed(awaitLaunched(id, file, 5000));
    assert.equal(ok, true);
    assert.ok(ms < 100);
  }
});

test('a launch is waited for once: later follow-ups go straight in', async () => {
  const file = transcript();
  noteLaunch('s7', 'words');
  await awaitLaunched('s7', file, 200);
  const [, ms] = await timed(awaitLaunched('s7', file, 5000));
  assert.ok(ms < 100);
});
