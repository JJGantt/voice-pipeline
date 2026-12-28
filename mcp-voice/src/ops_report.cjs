// Error reporting and heartbeats for a Node service. COPIED into each service from
// health/responder/report/report.js — edit it there and copy it out again (health/responder/README.md).
//
//   const ops = require('./report');
//   ops.install({ machine: 'fly', service: 'status-hub' });   // uncaught errors + console.error
//   ops.report(err, { context });                              // an error caught and handled
//   ops.report(msg, { machine, service, stack });              // on behalf of a client that sent it here
//   ops.report(msg, { service, diagnostic, trusted });         // with what an app's device knew (README § Crash reports);
//                                                              // `trusted` only when nobody but the owner can send it
//   ops.occurrence(msg);                                       // a failure handled by itself (a retry, a blip)
//   ops.beat(60);                                              // from the loop that does the work
//
// install() also sends every console.warn as an occurrence: never an incident by itself, but counted by
// the responder against its watch, which raises an incident when that rate is crossed.
//
// Env: OPS_TOKEN (required to send), OPS_URLS (comma list, first that answers wins; default the Fly
// responder), OPS_SPOOL (a file that holds what could not be sent, so a crash or an outage loses
// nothing; default in the OS temp dir), OPS_SEND_MS (how long each responder gets to answer; default 8000).
// OPS_TOKEN and OPS_URLS fall back to ~/.config/ops/env, which the
// Mac and the Pi both have.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const util = require('node:util');

// ~/.config/ops/env, written to the Mac and the Pi by bin/install-standby.sh, so a service there needs
// nothing in its own environment. A value set in the environment wins.
function machineEnv() {
  try {
    return Object.fromEntries(fs.readFileSync(path.join(os.homedir(), '.config/ops/env'), 'utf8').split('\n')
      .map((l) => l.trim()).filter((l) => l && !l.startsWith('#') && l.includes('='))
      .map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  } catch { return {}; }
}
const ENV = { ...machineEnv(), ...process.env };
const URLS = (ENV.OPS_URLS || 'https://ops-responder.fly.dev').split(',').map((s) => s.trim()).filter(Boolean);
const TOKEN = ENV.OPS_TOKEN || '';
const SEND_MS = Number(ENV.OPS_SEND_MS) || 8000;
let MACHINE = process.env.OPS_MACHINE || os.hostname();
let SERVICE = process.env.OPS_SERVICE || path.basename(process.argv[1] || 'node');
let SPOOL = process.env.OPS_SPOOL || '';
const origError = console.error.bind(console);
const origWarn = console.warn.bind(console);
// Set by install() when this process is not the service it names; see there.
let off = false;

// The same message repeated inside a short window is sent once, with its count. A service failing
// every few seconds is one problem; the responder counts it either way, this only spares the network.
const COALESCE_MS = 30e3;
const recent = new Map();

function spoolPath() { return SPOOL || path.join(os.tmpdir(), `ops-spool-${SERVICE.replace(/[^\w.-]/g, '_')}.jsonl`); }

function spoolAppend(kind, item) {
  try { fs.appendFileSync(spoolPath(), JSON.stringify({ kind, item }) + '\n'); } catch { /* nowhere left to put it */ }
}

async function post(kind, items) {
  if (off) return true;
  if (!TOKEN) return false;
  for (const u of URLS) {
    try {
      const r = await fetch(`${u}/${kind}`, {
        method: 'POST', signal: AbortSignal.timeout(SEND_MS),
        headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(items),
      });
      if (r.ok) return true;
    } catch { /* the next one */ }
  }
  return false;
}

let flushing = false;
// Whatever an outage left behind goes out with the next successful send.
async function flushSpool() {
  if (flushing) return;
  flushing = true;
  try {
    const p = spoolPath();
    if (!fs.existsSync(p)) return;
    const read = fs.readFileSync(p);
    const lines = read.toString().split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    const errors = lines.filter((l) => l.kind === 'error').map((l) => l.item);
    const occurrences = lines.filter((l) => l.kind === 'occurrence').map((l) => l.item);
    if ((!errors.length || await post('error', errors)) && (!occurrences.length || await post('occurrence', occurrences))) {
      // Only what was read goes: a report that failed while these were being sent was added after it.
      const left = fs.readFileSync(p).subarray(read.length);
      if (left.length) fs.writeFileSync(p, left); else fs.rmSync(p, { force: true });
    }
  } finally { flushing = false; }
}

// What is on its way and neither accepted nor spooled yet: a crash waits for it (fatal).
const inFlight = new Map();
function send(kind, item) {
  const p = deliver(kind, item);
  if (kind !== 'beat') { inFlight.set(p, { kind, item }); p.finally(() => inFlight.delete(p)); }
  return p;
}
async function deliver(kind, item) {
  if (await post(kind, [item])) { flushSpool(); return true; }
  // A missed beat is not worth keeping: the next one replaces it, and its absence is the signal.
  if (kind !== 'beat') spoolAppend(kind, item);
  return false;
}

function report(err, extra = {}) {
  const message = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  const fp = `${extra.service || ''}|${message.split('\n')[0].replace(/\d+/g, 'N').slice(0, 200)}`;
  const now = Date.now();
  const device = extra.diagnostic ? { diagnostic: extra.diagnostic, trusted: extra.trusted === true } : {};
  // Two crashes with one message can be two places in the code, so a crash is never folded into another.
  if (extra.diagnostic && extra.diagnostic.kind !== 'error') {
    return send('error', { machine: extra.machine || MACHINE, service: extra.service || SERVICE, message, at: new Date(now).toISOString(),
      stack: extra.stack, context: extra.context, ...device });
  }
  const seen = recent.get(fp);
  if (seen && now - seen.at < COALESCE_MS) { seen.count += 1; seen.last = now; return Promise.resolve(true); }
  // A tail is stamped with its latest repeat, not left for the responder to stamp on arrival: it can be
  // sent, or re-sent from the spool, minutes after its repeats, and the responder decides from `at`
  // whether they happened inside a network gap.
  if (seen && seen.count > 1) {
    send('error', { machine: seen.machine, service: seen.service, message: `${seen.message} (x${seen.count - 1} more in ${Math.round((now - seen.at) / 1000)}s)`, count: seen.count - 1, at: new Date(seen.last).toISOString() });
  }
  recent.set(fp, { at: now, last: now, count: 1, message, machine: extra.machine || MACHINE, service: extra.service || SERVICE });
  if (recent.size > 500) recent.delete(recent.keys().next().value);
  return send('error', { machine: extra.machine || MACHINE, service: extra.service || SERVICE, message, at: new Date(now).toISOString(),
    stack: err instanceof Error ? err.stack : extra.stack, context: extra.context, ...device });
}

const recentOcc = new Map();
function occurrence(msg, extra = {}) {
  const message = msg instanceof Error ? `${msg.name}: ${msg.message}` : String(msg);
  const fp = `${extra.service || ''}|${message.split('\n')[0].replace(/\d+/g, 'N').slice(0, 200)}`;
  const now = Date.now();
  const seen = recentOcc.get(fp);
  if (seen && now - seen.at < COALESCE_MS) { seen.count += 1; seen.last = now; return Promise.resolve(true); }
  if (seen && seen.count > 1) {
    send('occurrence', { machine: seen.machine, service: seen.service, message: seen.message, count: seen.count - 1, at: new Date(seen.last).toISOString() });
  }
  recentOcc.set(fp, { at: now, last: now, count: 1, message, machine: extra.machine || MACHINE, service: extra.service || SERVICE });
  if (recentOcc.size > 500) recentOcc.delete(recentOcc.keys().next().value);
  return send('occurrence', { machine: extra.machine || MACHINE, service: extra.service || SERVICE,
    message: message.slice(0, 2000), at: new Date(now).toISOString() });
}

function beat(everyS = 60, info) {
  return send('beat', { machine: MACHINE, service: SERVICE, every_s: everyS, info });
}

// Crash the way Node would have, once everything on its way has been accepted or spooled: this error, and
// any reported just before it. That includes a crash logged first and then thrown, which report() counts as
// a repeat of the one still being sent. Each send ends within SEND_MS a responder, so with one down this
// takes seconds, and only then; a shorter limit exits with the report in no responder and in no spool.
let dying = false;
async function fatal(err) {
  // Printing to a pipe whose reader has gone raises EPIPE, which lands here again.
  if (!(err && err.code === 'EPIPE')) origError(err);
  report(err);
  if (dying) return;
  dying = true;
  setTimeout(() => {
    for (const { kind, item } of inFlight.values()) spoolAppend(kind, item);
    process.exit(1);
  }, SEND_MS * URLS.length + 1000);
  while (inFlight.size) await Promise.allSettled([...inFlight.keys()]);
  process.exit(1);
}

function install(opts = {}) {
  MACHINE = opts.machine || MACHINE;
  SERVICE = opts.service || SERVICE;
  SPOOL = opts.spool || SPOOL;
  // 'fly' names the live service, and Fly sets FLY_APP_NAME on every machine. Without it this is the
  // same code loaded somewhere else (a script on the Mac requiring server.js), and it would file its
  // failures, and its beats, as the live service's. So it sends nothing.
  if (MACHINE === 'fly' && !process.env.FLY_APP_NAME) {
    off = true;
    origError(`[ops] ${SERVICE} names machine 'fly' but FLY_APP_NAME is unset: not reporting`);
  }
  process.on('uncaughtException', fatal);
  process.on('unhandledRejection', (e) => fatal(e instanceof Error ? e : new Error(String(e))));
  console.error = (...args) => {
    origError(...args);
    const err = args.find((a) => a instanceof Error);
    const text = util.format(...args);
    report(err ? Object.assign(new Error(text), { name: err.name, stack: err.stack }) : text);
  };
  console.warn = (...args) => {
    origWarn(...args);
    occurrence(util.format(...args));
  };
  flushSpool();
}

module.exports = { install, report, occurrence, beat };
