// The shared HTTP server: the token and Host gates, /healthz, one Server per MCP session carrying the
// caller's X-Hub-Session-Id, 404 for a session this process does not know, and the idle sweep.
// Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { serveHttp, IDLE_MS } from '../src/httpServe.js';

// Each test on its own port: fetch's pool keeps sockets to a closed server, and reusing one fails.
let PORT = 27390;
let BASE;
const AUTH = { authorization: 'Bearer tok' };
const MCP = { ...AUTH, accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } };

function start() {
  PORT += 1;
  BASE = `http://127.0.0.1:${PORT}`;
  const callers = [];
  const s = serveHttp({
    port: PORT, token: 'tok', log: () => {},
    createServer: (caller) => {
      callers.push(caller);
      const srv = new Server({ name: 't', version: '1' }, { capabilities: { tools: {} } });
      srv.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: `who_${caller.hubSessionId}`, inputSchema: { type: 'object' } }] }));
      return srv;
    },
  });
  return new Promise((r) => s.server.listen(PORT, '127.0.0.1', () => r({ s, callers })));
}

async function body(r) {
  const t = await r.text();
  const line = t.split('\n').find((l) => l.startsWith('data: '));
  return JSON.parse(line ? line.slice(6) : t);
}

async function open(extra = {}) {
  const r = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { ...MCP, ...extra }, body: JSON.stringify(INIT) });
  assert.equal(r.status, 200);
  await r.text();
  const sid = r.headers.get('mcp-session-id');
  const h = { ...MCP, 'mcp-session-id': sid, 'mcp-protocol-version': '2025-06-18' };
  await fetch(`${BASE}/mcp`, { method: 'POST', headers: h, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
  return h;
}

test('gates: token, host, health', async () => {
  const { s } = await start();
  try {
    assert.equal((await fetch(`${BASE}/healthz`)).status, 401);
    assert.equal((await fetch(`${BASE}/mcp`, { method: 'POST', headers: { ...MCP, authorization: 'Bearer no' }, body: JSON.stringify(INIT) })).status, 401);
    const h = await fetch(`${BASE}/healthz`, { headers: AUTH });
    assert.equal(h.status, 200);
    assert.equal(await h.text(), 'ok');
    // fetch will not send a forged Host, so go through node:http.
    const http = await import('node:http');
    const code = await new Promise((r) => http.get({ host: '127.0.0.1', port: PORT, path: '/healthz', headers: { ...AUTH, host: 'evil.example' } }, (res) => { res.resume(); r(res.statusCode); }));
    assert.equal(code, 421);
  } finally { await s.close(); }
});

test('each session gets its own server with the caller it named', async () => {
  const { s, callers } = await start();
  try {
    const a = await open({ 'x-hub-session-id': 's-aaa' });
    const b = await open({});
    assert.deepEqual(callers.map((c) => c.hubSessionId), ['s-aaa', null]);
    const ta = await body(await fetch(`${BASE}/mcp`, { method: 'POST', headers: a, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) }));
    const tb = await body(await fetch(`${BASE}/mcp`, { method: 'POST', headers: b, body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) }));
    assert.equal(ta.result.tools[0].name, 'who_s-aaa');
    assert.equal(tb.result.tools[0].name, 'who_null');
    assert.equal(s.sessions.size, 2);
  } finally { await s.close(); }
});

test('a session this process does not know is answered 404, so the client initializes again', async () => {
  const { s } = await start();
  try {
    const r = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { ...MCP, 'mcp-session-id': 'from-before-a-restart' }, body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) });
    assert.equal(r.status, 404);
    assert.equal((await r.json()).error.code, -32001);
  } finally { await s.close(); }
});

test('the sweep closes idle sessions and keeps one with an open stream or a recent request', async () => {
  const { s } = await start();
  try {
    await open({ 'x-hub-session-id': 's-idle' });
    await open({ 'x-hub-session-id': 's-streaming' });
    await open({ 'x-hub-session-id': 's-recent' });
    const [idle, streaming, recent] = [...s.sessions.values()];
    const now = Date.now() + IDLE_MS + 1;
    streaming.streams = 1;
    recent.last = now;
    assert.equal(s.sweep(now), 1);
    assert.equal(s.sessions.size, 2);
    assert.ok(![...s.sessions.values()].includes(idle));
  } finally { await s.close(); }
});
