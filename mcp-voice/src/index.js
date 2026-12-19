#!/usr/bin/env node

// "voice" MCP server over stdio: the voice worker's own copy. Sessions share http.js instead.

import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createRequire } from 'node:module';
import { createServer } from './server.js';
import { watchStdout } from './stdoutGone.js';

// Errors go to the ops responder (health/responder). ops_report.cjs is a copy of its reporter (edit
// it there). This runs as a subprocess of the voice worker, not as a service, so
// it reports but never beats. The reporter writes only to stderr; stdout is the MCP transport.
const ops = createRequire(import.meta.url)('./ops_report.cjs');
ops.install({
  machine: process.env.OPS_MACHINE || (process.env.FLY_APP_NAME ? 'fly' : process.platform === 'darwin' ? 'mac' : 'pi'),
  service: 'voice-mcp',
});

watchStdout(process.stdout, {
  warn: (m) => ops.occurrence(m),
  error: (m) => ops.report(m),
  exit: (code) => process.exit(code),
});

async function main() {
  const transport = new StdioServerTransport();
  await createServer().connect(transport);
}

main().catch((err) => {
  console.error('voice MCP server error:', err);
  process.exit(1);
});
