import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { poster } from '../src/post.js';
import { startLive } from '../src/live.js';

// A server that never answers on the connections `swallow` picks, by number from 1.
async function server(swallow = () => false, status = 200) {
  let conns = 0;
  const seen = [];
  const s = http.createServer((q, r) => {
    let b = '';
    q.on('data', (c) => { b += c; }).on('end', () => {
      if (q.socket.dead) return;
      seen.push({ conn: q.socket.n, body: b });
      r.statusCode = status; r.end('{}');
    });
  });
  s.on('connection', (c) => { c.n = ++conns; c.dead = swallow(conns); });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${s.address().port}/live`, seen, conns: () => conns,
    drop: () => s.closeAllConnections(), close: () => { s.closeAllConnections(); s.close(); } };
}

test('posts one after another share one connection', async () => {
  const s = await server(), p = poster(s.url);
  for (let i = 0; i < 4; i++) assert.deepEqual(await p.post(`${i}`), { status: 200, rescued: null });
  assert.equal(s.conns(), 1);
  assert.deepEqual(s.seen.map((x) => x.body), ['0', '1', '2', '3']);
  p.close(); s.close();
});

test('a connection that carries nothing costs a retry, not the post, and is not used again', async () => {
  const s = await server((n) => n === 1), p = poster(s.url, { timeout: 2000, again: 100 });
  const first = await p.post('a');
  assert.equal(first.status, 200);
  assert.match(first.rescued, /^new connection: waiting for the answer/);
  assert.deepEqual(s.seen, [{ conn: 2, body: 'a' }]);
  assert.deepEqual(await p.post('b'), { status: 200, rescued: null });
  p.close(); s.close();
});

test('a kept connection the other end has closed is replaced at once', async () => {
  const s = await server(), p = poster(s.url, { timeout: 4000, again: 3000 });
  await p.post('a');
  s.drop();
  const t = performance.now();
  assert.equal((await p.post('b')).status, 200);
  assert.ok(performance.now() - t < 1500);
  p.close(); s.close();
});

test('no answer on either connection is a timeout naming the step of both', async () => {
  const s = await server(() => true), p = poster(s.url, { timeout: 400, again: 100 });
  await assert.rejects(p.post('a'), (e) => e.name === 'TimeoutError'
    && e.steps.split('; ').length === 2 && /waiting for the answer/.test(e.steps));
  assert.equal(s.conns(), 2);
  p.close(); s.close();
});

test('a refused connection keeps its own error code, and an error status is an answer', async () => {
  const gone = await server(); gone.close();
  const p = poster(gone.url, { timeout: 2000, again: 100 });
  await assert.rejects(p.post('a'), (e) => e.code === 'ECONNREFUSED' && /ECONNREFUSED while/.test(e.steps));
  const bad = await server(undefined, 503), q = poster(bad.url);
  assert.equal((await q.post('a')).status, 503);
  p.close(); q.close(); bad.close();
});

test('a beat saved by its second connection is reported as that, with the step, and not as a miss', async () => {
  const s = await server((n) => n === 1), said = [], warn = console.warn;
  console.warn = (m) => said.push(m);
  const stop = startLive('test', { url: s.url, token: 't', every: 60000, timeout: 5000 });
  try { for (let i = 0; i < 60 && !said.length; i++) await new Promise((r) => setTimeout(r, 50)); }
  finally { console.warn = warn; stop(); s.close(); }
  assert.equal(s.seen.length, 1);
  assert.equal(said.length, 1);
  assert.match(said[0], /^\[live\] a \/live beat landed only on its second connection\nnew connection: waiting for the answer/);
});
