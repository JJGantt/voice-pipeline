import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { facts, freshProcessReaches, leaveNote, reportNote, restartIfStuck, step } from '../src/stuck.js';
import { startLive, STUCK_MISSES } from '../src/live.js';

const noteFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'stuck-')), 'state', 'note.json');
const recorder = () => { const said = []; return { said, warn: (m) => said.push(['warn', m]), error: (m) => said.push(['error', m]) }; };
const listen = (handler) => new Promise((r) => { const s = http.createServer(handler).listen(0, '127.0.0.1', () => r(s)); });
const URL_ = 'https://responder.example/live';

test('a step says how long it took, what it failed with, or that it never answered', async () => {
  assert.match(await step('a', async () => {}), /^a: \d+ ms$/);
  assert.equal(await step('b', async () => { throw Object.assign(new Error('x'), { code: 'ENOTFOUND' }); }), 'b: ENOTFOUND');
  assert.equal(await step('c', () => new Promise(() => {}), 20), 'c: no answer in 20 ms');
});

test('the facts name each step and what the process holds open', async () => {
  const said = await facts('localhost', { ms: 500 });
  for (const part of ['system name lookup: ', 'DNS server asked directly: ', 'async file read: ', 'open: ']) assert.ok(said.includes(part), said);
});

test('a stuck process is restarted, and the next one reports it once with the facts', async () => {
  const file = noteFile(), log = recorder();
  let killed = 0;
  const did = await restartIfStuck(URL_, { file, log, now: () => 1000, fresh: async () => true,
    look: async (h) => `lookup of ${h} hung`, sample: async () => '; threads', kill: () => { killed++; } });
  assert.equal(did, 'restarted');
  assert.equal(killed, 1);
  assert.equal(reportNote({ file, log, now: 6000 }), true);
  assert.equal(log.said.length, 1);
  assert.match(log.said[0][1], /restarted\n.*back after 5 s; lookup of responder\.example hung; threads/);
  assert.equal(reportNote({ file, log }), false);
});

test('an outage at the other end, or a restart that did not help, kills nothing', async () => {
  const file = noteFile(), log = recorder();
  const opts = { file, log, look: async () => 'facts', sample: async () => '', kill: () => assert.fail('killed') };
  assert.equal(await restartIfStuck(URL_, { ...opts, fresh: async () => false }), 'not this process');
  assert.equal(fs.existsSync(file), false);
  leaveNote('w', 'd', { file, now: 1000 });
  assert.equal(await restartIfStuck(URL_, { ...opts, now: () => 60000, fresh: async () => true }), 'restarted already');
  assert.equal(log.said[0][0], 'error');
});

test('no note, nothing reported', () => {
  const log = recorder();
  assert.equal(reportNote({ file: noteFile(), log }), false);
  assert.deepEqual(log.said, []);
});

test('a fresh process reaches a server that answers, whatever the status, and not one that is gone', async () => {
  const s = await listen((_q, r) => { r.statusCode = 404; r.end(); });
  const url = `http://127.0.0.1:${s.address().port}/`;
  assert.equal(await freshProcessReaches(url), true);
  await new Promise((r) => s.close(r));
  assert.equal(await freshProcessReaches(url), false);
});

// Beats against a real local responder that answers only some of them, with an independent host up or down.
async function beats({ answersEvery = 0, probeOk = true }) {
  let n = 0;
  const responder = await listen((_q, r) => { n++; if (answersEvery && n % answersEvery === 0) r.end('{}'); });
  const other = await listen((_q, r) => { r.statusCode = probeOk ? 200 : 503; r.end(); });
  const warn = console.warn;
  console.warn = () => {};
  let calls = 0;
  const stop = startLive('test', { url: `http://127.0.0.1:${responder.address().port}/live`, token: 't', every: 200, timeout: 150,
    probe: `http://127.0.0.1:${other.address().port}/`, onStuck: async () => { calls++; stop(); } });
  await new Promise((r) => setTimeout(r, 2500));
  stop();
  console.warn = warn;
  for (const s of [responder, other]) { s.closeAllConnections(); s.close(); }
  return { calls, n };
}

test('beats that keep failing while the internet answers are handed on once', async () => {
  const { calls, n } = await beats({});
  assert.equal(calls, 1);
  assert.ok(n >= STUCK_MISSES);
});

test('a beat that lands in between, or a machine that is offline, is not', async () => {
  assert.equal((await beats({ answersEvery: 2 })).calls, 0);
  assert.equal((await beats({ probeOk: false })).calls, 0);
});
