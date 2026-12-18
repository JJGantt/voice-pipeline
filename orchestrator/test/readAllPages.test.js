import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readAllPages } from '../src/supabase.js';

// A stand-in for PostgREST: `total` rows, answering at most `cap` per request whatever limit is asked.
function server(total, cap = 1000) {
  const rows = Array.from({ length: total }, (_, i) => ({ id: `r${String(i).padStart(5, '0')}` }));
  const asked = [];
  const send = async (url) => {
    const u = new URL(url);
    asked.push(u.search);
    const limit = Math.min(Number(u.searchParams.get('limit')), cap);
    const offset = Number(u.searchParams.get('offset'));
    return { ok: true, json: async () => rows.slice(offset, offset + limit) };
  };
  return { send, asked };
}

test('every row comes back when there are more than the server answers at once', async () => {
  const s = server(1005);
  const got = await readAllPages('desk_sessions?worker=eq.desk&select=*', 'test', { send: s.send });
  assert.equal(got.length, 1005);
  assert.equal(new Set(got.map((r) => r.id)).size, 1005);
  assert.ok(s.asked.every((q) => q.includes('order=id')), 'pages are read in a fixed order');
});

test('a short first page is the whole answer, in one request', async () => {
  const s = server(12);
  assert.equal((await readAllPages('desk_sessions?select=*', 'test', { send: s.send })).length, 12);
  assert.equal(s.asked.length, 1);
});

test('an exact multiple of the page ends on the empty page after it', async () => {
  const s = server(1000);
  assert.equal((await readAllPages('desk_sessions?select=*', 'test', { send: s.send })).length, 1000);
});

test('a refused page is an error naming the read, never a partial list', async () => {
  let n = 0;
  const send = async () => (++n === 1
    ? { ok: true, json: async () => Array.from({ length: 500 }, (_, i) => ({ id: i })) }
    : { ok: false, status: 503, text: async () => 'down' });
  await assert.rejects(readAllPages('desk_sessions?select=*', 'deskSessionsFor', { send }), /deskSessionsFor 503: down/);
});
