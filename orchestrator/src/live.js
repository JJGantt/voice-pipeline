// The fast liveness beat to the ops responder: POST /live every 5s, from pi-desk on the Pi and from the
// Mac's orchestrator (health/responder/README.md). The responder holds the last beat per machine in
// memory and declares a machine DOWN after 15s of silence, then moves its sessions somewhere that is
// up (`evacuate`, contract §3-4). That is how a machine that dies mid-turn loses seconds rather than
// the minutes worker_presence staleness takes.
//
// A heartbeat is the one kind of timer that has to exist: a machine that is gone sends nothing, so its
// absence can only be read from silence. It writes nothing to the database. On the Mac, sleeping
// suspends the timer with everything else, which is correct: a sleeping Mac's sessions are frozen and
// have to move too.
//
// Each beat goes over a connection kept open, and once more over a new one when no answer has come in 1.5 s
// (post.js), so a beat is missed only when both fail. One that landed only the second time is an occurrence.
//
// Fire-and-forget: a beat never waits on the one before. A miss is an OCCURRENCE (console.warn, which the
// ops reporter counts), at most one a minute per kind, and each miss is sorted by where it failed, so a
// machine's own network blinking (a weak Wi-Fi link) is counted apart from the responder failing to answer:
//   network down  - the OS refused the connection itself (no route, no DNS, connect timed out), or a
//                   second, independent host was unreachable at the same moment. The awake twin of a
//                   closed lid: nothing to fix in code, and the 15s DOWN deadline still covers an outage.
//   responder unreachable - this machine's network reached the internet but not the responder.
//   answered <status> - the responder answered, with an error.
// `responder unreachable` on STUCK_MISSES beats in a row is handed to `onStuck`, which restarts the process when it is
// the one at fault (stuck.js). Each one logged also says which step hung: the name lookup, DNS or the connect.
// A beat this process sent late is none of these: something blocked it (`stalled`), and the responder can
// only read that silence as the machine being off the network. It is an occurrence naming the stall.
// The fingerprint is the first line only (responder lib/store.js), so the cause and the probe's result
// ride on a second line without splitting the count.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { poster } from './post.js';
import { facts } from './stuck.js';

const LIVE_MS = Number(process.env.LIVE_MS || 5000);
const LIVE_TIMEOUT_MS = 5000;
const MISS_LOG_MS = 60000;
const STALL_MS = 5000;   // a whole beat missed
export const STUCK_MISSES = 3;
const PROBE_URL = 'https://1.1.1.1/cdn-cgi/trace';
const PROBE_TIMEOUT_MS = 3000;
// Error codes only this machine's own network stack produces: the connection never left it.
const LOCAL_CODES = new Set(['ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EADDRNOTAVAIL', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT']);

// Where a failed beat failed: 'network down' or 'responder unreachable'. `probeOk` is whether the
// independent host answered just after; it is only consulted when the code alone does not decide.
export function classifyMiss(code, probeOk) {
  if (LOCAL_CODES.has(code)) return 'network down';
  return probeOk ? 'responder unreachable' : 'network down';
}

/** Milliseconds a beat was late by, `sinceLast` after the one before, when this process was blocked; else 0. */
export function stalled(sinceLast, every = LIVE_MS) {
  const late = sinceLast - every;
  return late >= STALL_MS ? late : 0;
}

function causeOf(e) {
  if (e?.name === 'TimeoutError') return 'TimeoutError';
  return e?.cause?.code || e?.code || e?.cause?.name || e?.name || 'unknown';
}

// OPS_TOKEN as the ops reporter finds it (ops_report.cjs): the environment, else ~/.config/ops/env,
// which both machines have.
function opsToken() {
  if (process.env.OPS_TOKEN) return process.env.OPS_TOKEN;
  try {
    const line = fs.readFileSync(path.join(os.homedir(), '.config/ops/env'), 'utf8').split('\n')
      .map((l) => l.trim()).find((l) => l.startsWith('OPS_TOKEN='));
    return line ? line.slice('OPS_TOKEN='.length) : '';
  } catch { return ''; }
}

export function startLive(machine, { url = process.env.OPS_LIVE_URL || 'https://ops-responder.fly.dev/live',
  onStuck = null, every = LIVE_MS, timeout = LIVE_TIMEOUT_MS, probe = PROBE_URL, token = opsToken() } = {}) {
  if (!token) {
    console.error(`[live] no OPS_TOKEN (environment or ~/.config/ops/env) — ${machine} sends no /live beat`);
    return () => {};
  }
  const lastMissLog = new Map();
  let unreachable = 0, handling = false;   // beats in a row that failed while the internet answered
  // `boot` (ms) lets the responder tell a machine that RESTARTED during a silence (booted after its last
  // beat: a crash, a freeze or a forced reset) from one that slept or lost the network.
  const body = JSON.stringify({ machine, boot: Math.round(Date.now() - os.uptime() * 1000) });
  const due = (kind) => Date.now() - (lastMissLog.get(kind) || 0) >= MISS_LOG_MS;
  const miss = (kind, detail) => {
    if (!due(kind)) return;
    lastMissLog.set(kind, Date.now());
    console.warn(`[live] /live beat missed: ${kind}\n${detail}`);
  };
  const failed = (e) => {
    const code = causeOf(e);
    // When several addresses were tried, the first one's failure only: at home the IPv6 one always answers
    // EHOSTUNREACH, which the responder reads as this machine's network being down (`localNetwork`). The load
    // is there because a machine too busy to send a beat times out as well.
    const why = e?.errors?.[0]?.message;
    const detail = `${e.message || 'no connection'}; cause ${code}${why ? ` (${why})` : ''}; ${e.steps}; load ${os.loadavg()[0].toFixed(1)}`;
    if (LOCAL_CODES.has(code)) return miss(classifyMiss(code), detail);
    fetch(probe, { signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) }).then((r) => r.ok, () => false).then(async (ok) => {
      const kind = classifyMiss(code, ok);
      const said = `${detail}; independent host ${ok ? 'reachable' : 'unreachable'}`;
      if (!ok) { unreachable = 0; return miss(kind, said); }
      unreachable++;
      if (due(kind)) miss(kind, `${said}; ${await facts(new URL(url).hostname)}`);
      if (unreachable < STUCK_MISSES || !onStuck || handling) return;
      handling = true;
      try { await onStuck(url); } finally { handling = false; unreachable = 0; }
    }).catch((err) => console.error(`[live] handling a missed beat failed: ${err.stack || err}`));
  };
  const sender = poster(url, { timeout, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } });
  const beat = () => {
    sender.post(body).then(({ status, rescued }) => {
      unreachable = 0;
      if (status < 200 || status > 299) return miss(`answered ${status}`, url);
      if (rescued && due('rescued')) {
        lastMissLog.set('rescued', Date.now());
        console.warn(`[live] a /live beat landed only on its second connection\n${rescued}; load ${os.loadavg()[0].toFixed(1)}`);
      }
    }, failed);
  };
  beat();
  // The monotonic clock: a step of the wall clock at a time sync is not a stall.
  let last = performance.now();
  const timer = setInterval(() => {
    const late = stalled(performance.now() - last, every);
    last = performance.now();
    // Not on the Mac, where a late timer is a closed lid.
    if (late && process.platform !== 'darwin') console.warn(`[live] this process was blocked for ${Math.round(late / 1000)}s and sent no /live beat`);
    beat();
  }, every);
  return () => { clearInterval(timer); sender.close(); };
}
