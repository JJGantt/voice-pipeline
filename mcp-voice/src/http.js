#!/usr/bin/env node
// The `voice` MCP served over HTTP on 127.0.0.1:27195: one long-running process per machine that
// every Claude session shares, in place of a copy each session started over stdio (README § Shared
// server). Config in mcp-voice/.env (gitignored): VOICE_MCP_TOKEN, SUPABASE_URL, SUPABASE_KEY.
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const envFile = path.join(here, '..', '.env');
if (existsSync(envFile)) process.loadEnvFile(envFile);

const ops = createRequire(import.meta.url)('./ops_report.cjs');
ops.install({
  machine: process.env.OPS_MACHINE || (process.env.FLY_APP_NAME ? 'fly' : process.platform === 'darwin' ? 'mac' : 'pi'),
  service: 'voice-mcp',
});

const { serveHttp } = await import('./httpServe.js');
const { createServer } = await import('./server.js');

const PORT = Number(process.env.VOICE_MCP_PORT || 27195);
const BEAT_S = 60;
const token = process.env.VOICE_MCP_TOKEN || '';
if (!token) {
  console.error('VOICE_MCP_TOKEN is unset: refusing to serve unauthenticated');
  process.exit(2);
}

const s = serveHttp({ port: PORT, token, createServer: () => createServer() });
s.server.on('error', (e) => { console.error(`voice-mcp cannot listen on ${PORT}:`, e); process.exit(1); });
s.server.listen(PORT, '127.0.0.1');

// Beats only while the server answers on its own port, so one that is up but not serving goes silent.
async function beat() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/healthz`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) });
    if (r.ok) ops.beat(BEAT_S);
    else console.error(`voice-mcp /healthz answered ${r.status}`);
  } catch (e) {
    console.error('voice-mcp is not answering on its own port:', e);
  }
}
setTimeout(beat, 2000);
setInterval(beat, BEAT_S * 1000);
