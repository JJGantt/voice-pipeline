// A channel must still deliver after Supabase drops its socket, or after a backstop rejoins it, not only say
// SUBSCRIBED (realtime.js watchTable). Runs the real client against a stand-in Realtime server that joins
// channels and sends one row to each.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';

const server = new WebSocketServer({ port: 0 });
await new Promise((r) => server.once('listening', r));
process.env.SUPABASE_URL = `http://127.0.0.1:${server.address().port}`;
process.env.SUPABASE_KEY = 'k';
const { watchTable } = await import('../src/realtime.js');

// Joined channels: topic -> { ws, joinRef, ids }. A leave, or the socket closing, ends one.
const joined = new Map();
let nextId = 1;
server.on('connection', (ws) => {
  ws.on('message', (raw) => {
    const [joinRef, ref, topic, event, payload] = JSON.parse(raw);
    const reply = (response) => ws.send(JSON.stringify([joinRef, ref, topic, 'phx_reply', { status: 'ok', response }]));
    if (event === 'phx_join') {
      const changes = payload.config.postgres_changes.map((c) => ({ ...c, id: nextId++ }));
      joined.set(topic, { ws, joinRef, ids: changes.map((c) => c.id) });
      reply({ postgres_changes: changes });
    } else {
      if (event === 'phx_leave' && joined.get(topic)?.joinRef === joinRef) joined.delete(topic);
      reply({});
    }
  });
  ws.on('close', () => { for (const [t, c] of joined) if (c.ws === ws) joined.delete(t); });
});
const insertRow = (id) => {
  for (const [topic, { ws, joinRef, ids }] of joined) {
    ws.send(JSON.stringify([joinRef, null, topic, 'postgres_changes', { ids, data: {
      type: 'INSERT', schema: 'public', table: 'desk_commands', commit_timestamp: new Date().toISOString(),
      columns: [{ name: 'id', type: 'text' }], record: { id }, errors: null } }]));
  }
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (ok, ms = 8000) => { for (const end = Date.now() + ms; Date.now() < end && !ok();) await wait(20); return ok(); };

test('a row inserted after the socket was dropped, or after a rejoin, is delivered once', async () => {
  const got = [];
  const rt = watchTable({ channel: 'c', table: 'desk_commands', event: 'INSERT', onChange: (p) => got.push(p.new.id), tag: 'test' });
  assert.ok(await until(() => rt.isHealthy()), 'never subscribed');
  await wait(100);
  insertRow('before');
  await until(() => got.length);
  assert.deepEqual(got, ['before']);

  for (const ws of server.clients) ws.terminate();
  assert.ok(await until(() => !rt.isHealthy()), 'the drop was not noticed');
  await wait(4500);                    // past the client's own rejoin (1 s) and the rebuild after it (3 s)
  assert.ok(rt.isHealthy(), 'not subscribed again');
  insertRow('after');
  await wait(300);
  assert.deepEqual(got, ['before', 'after']);
  assert.equal(joined.size, 1);        // the old channel is gone, not left beside the new one

  rt.rejoin();                         // what the backstops do with a channel they caught deaf
  assert.ok(await until(() => rt.isHealthy()), 'never subscribed after rejoin');
  await wait(300);
  insertRow('rejoined');
  await wait(300);
  assert.deepEqual(got, ['before', 'after', 'rejoined']);
  rt.stop();
});

test('a subscription wiped just after a drop is made again, once, and what was missed is read', async () => {
  const got = [];
  let joins = 0;
  const rt = watchTable({ channel: 'w', table: 'desk_commands', event: 'INSERT', onChange: (p) => got.push(p.new.id),
    onJoin: () => { joins += 1; }, tag: 'test', renewMs: 2500 });
  assert.ok(await until(() => rt.isHealthy()), 'never subscribed');
  await wait(3000);
  assert.equal(joins, 1);              // a first join is not renewed: nothing was dropped

  for (const ws of server.clients) ws.terminate();
  assert.ok(await until(() => !rt.isHealthy()), 'the drop was not noticed');
  await wait(3800);                    // rejoined, and rebuilt 3 s after the drop
  assert.ok(rt.isHealthy(), 'not subscribed again');
  joined.clear();                      // the restarted server deletes what joined while it was starting
  insertRow('lost');
  await wait(2700);
  assert.ok(rt.isHealthy(), 'not subscribed after renewing');
  insertRow('after');
  await wait(200);
  assert.deepEqual(got, ['after']);
  const settled = joins;
  assert.ok(settled >= 3, `joined ${settled} times`);   // onJoin is where 'lost' is read
  await wait(3000);
  assert.equal(joins, settled);        // renewed once, not every renewMs
  rt.stop();
});

test.after(() => {
  for (const ws of server.clients) ws.terminate();
  server.close();
  setTimeout(() => process.exit(process.exitCode ?? 0), 200).unref();
});
