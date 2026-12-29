// The bell, with the real Supabase client against a local socket that answers as Realtime does.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { test } from 'node:test';
import { createClient } from '@supabase/supabase-js';
import { WebSocketServer } from 'ws';
import { database } from '../db.js';

async function supabase() {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ access_token: 'a.b.c', token_type: 'bearer', expires_in: 3600, refresh_token: 'r', user: { id: 'u' } }));
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws) => ws.on('message', (raw) => {
    const [joinRef, ref, topic, event, payload] = JSON.parse(raw);
    const changes = (payload?.config?.postgres_changes || []).map((c, i) => ({ ...c, id: i + 1 }));
    ws.send(JSON.stringify([joinRef, ref, topic, 'phx_reply', { status: 'ok', response: event === 'phx_join' ? { postgres_changes: changes } : {} }]));
  }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const drop = () => wss.clients.forEach((c) => c.terminate());
  return { url: `http://127.0.0.1:${server.address().port}`, drop, close: () => { drop(); server.closeAllConnections(); server.close(); } };
}
const until = async (what, fn) => {
  for (const end = Date.now() + 8e3; !fn();) {
    if (Date.now() > end) throw new Error(`never: ${what}`);
    await new Promise((r) => { setTimeout(r, 20); });
  }
};

test('a dropped bell is one warning, joins again by itself, and says how long it was down', async () => {
  const fake = await supabase();
  const warned = [], logged = [], states = [];
  let client;
  const db = database({ SUPABASE_URL: fake.url, SUPABASE_PUBLISHABLE_KEY: 'k', SUPABASE_SVC_EMAIL: 'e', SUPABASE_SVC_PASSWORD: 'p' },
    { create: (...a) => (client = createClient(...a)), log: { warn: (m) => warned.push(m), log: (m) => logged.push(m) } });
  try {
    await db.listen(() => {}, (ok) => states.push(ok));
    await until('subscribed', () => states.at(-1) === true);
    assert.deepEqual([warned, logged], [[], []]);
    fake.drop();
    await until('subscribed again', () => states.includes(false) && states.at(-1) === true);
    assert.equal(warned.length, 1);
    assert.match(warned[0], /^\[rented-desk\] bell: CHANNEL_ERROR .*1006/);
    assert.equal(logged.length, 1);
    assert.match(logged[0], /bell: back after \d+\.\d s; it had held \d+ s$/);
  } finally {
    await client.realtime.disconnect();
    fake.close();
  }
});
