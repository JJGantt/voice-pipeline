// Serve an MCP server over streamable HTTP: one long-running process per machine that every Claude
// session shares, in place of a copy started by each session over stdio.
//
// - Listens on 127.0.0.1 and requires a bearer token anyway, and checks the Host header (DNS rebinding).
// - Each MCP session (one per connected Claude process) gets its own Server from `createServer`, which is
//   handed the caller's `X-Hub-Session-Id` header: the session's own $HUB_SESSION_ID, filled in by
//   Claude Code from the registration `"X-Hub-Session-Id": "${HUB_SESSION_ID:-}"`.
// - A request for a session this process does not know (it restarted) is answered 404, which Claude Code
//   meets by initializing again and retrying the call, so a restart never breaks an open session.
// - A session whose client is gone (no request and no open GET stream for IDLE_MS) is closed, so the
//   map cannot grow without end; a client that was only quiet comes back through the same 404 path.
import http from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

export const SESSION_HEADER = 'x-hub-session-id';
export const IDLE_MS = 10 * 60_000;

function tokenOk(header, token) {
  const offered = /^bearer /i.test(header || '') ? header.slice(7) : '';
  const a = Buffer.from(offered), b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function send(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

/**
 * @param {object} o
 * @param {number} o.port
 * @param {string} o.token
 * @param {(caller: {hubSessionId: string|null}) => import('@modelcontextprotocol/sdk/server/index.js').Server} o.createServer
 * @param {(level: 'error'|'info', msg: string) => void} [o.log]
 * @returns {{ server: http.Server, sessions: Map<string, any>, sweep: (now?: number) => number, close: () => Promise<void> }}
 */
export function serveHttp(o) {
  if (!o.token) throw new Error('no token: refusing to serve unauthenticated');
  const log = o.log || ((level, msg) => (level === 'error' ? console.error : console.log)(msg));
  const hosts = new Set([`127.0.0.1:${o.port}`, `localhost:${o.port}`]);
  /** @type {Map<string, {transport: StreamableHTTPServerTransport, server: any, last: number, streams: number}>} */
  const sessions = new Map();

  async function handle(req, res) {
    if (!hosts.has(String(req.headers.host || '').toLowerCase())) return send(res, 421, { error: 'invalid host' });
    if (!tokenOk(req.headers.authorization, o.token)) return send(res, 401, { error: 'unauthorized' });
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/healthz') return res.writeHead(200, { 'content-type': 'text/plain' }).end('ok');
    if (url.pathname !== '/mcp') return send(res, 404, { error: 'not found' });

    const sid = req.headers['mcp-session-id'];
    if (sid) {
      const s = sessions.get(String(sid));
      if (!s) return send(res, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null });
      s.last = Date.now();
      if (req.method === 'GET') {
        s.streams++;
        res.on('close', () => { s.streams--; s.last = Date.now(); });
      }
      return s.transport.handleRequest(req, res);
    }
    if (req.method !== 'POST') return send(res, 400, { jsonrpc: '2.0', error: { code: -32000, message: 'no session' }, id: null });

    const hubSessionId = String(req.headers[SESSION_HEADER] || '').trim() || null;
    const server = o.createServer({ hubSessionId });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => { sessions.set(id, { transport, server, last: Date.now(), streams: 0 }); },
    });
    transport.onclose = () => { if (transport.sessionId) sessions.delete(transport.sessionId); };
    await server.connect(transport);
    await transport.handleRequest(req, res);
    if (!transport.sessionId) await server.close();   // not an initialize: nothing to keep
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      log('error', `request failed: ${e?.stack || e}`);
      if (!res.headersSent) send(res, 500, { jsonrpc: '2.0', error: { code: -32603, message: String(e?.message || e) }, id: null });
    });
  });

  function sweep(now = Date.now()) {
    let n = 0;
    for (const [id, s] of sessions) {
      if (s.streams > 0 || now - s.last < IDLE_MS) continue;
      sessions.delete(id);
      s.server.close().catch(() => {});
      n++;
    }
    return n;
  }
  const sweeper = setInterval(sweep, 60_000);
  sweeper.unref();

  return {
    server,
    sessions,
    sweep,
    close: async () => {
      clearInterval(sweeper);
      for (const s of sessions.values()) await s.server.close().catch(() => {});
      sessions.clear();
      await new Promise((r) => { server.close(() => r()); server.closeAllConnections(); });
    },
  };
}

