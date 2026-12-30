// A process whose own networking has stopped while the machine's works: requests to any host by NAME time
// out, a literal IP still answers, and a fresh process on the same machine connects at once. Nothing inside
// the process recovers from it; a restart does. Why Node gets there is not known, so each time records
// which step hung (`facts`) and, on the Mac, the process's threads.
//
// The process that is stuck cannot report: its requests are what is failing, and it is killed at once. So it
// leaves a note on disk and the process launchd starts next reports it (`reportNote`).
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const STEP_MS = 2000;
const AGAIN_MS = 600000;   // a restart that did not help is not repeated sooner than this
export const NOTE = path.join(os.homedir(), '.local/state/voice-orchestrator/stuck.json');
const SAMPLE = path.join(os.homedir(), 'Library/Logs/voice-orchestrator.stuck.sample.txt');

/** `name: 12 ms`, `name: <error code>` or `name: no answer in 2000 ms`. */
export async function step(name, start, ms = STEP_MS) {
  const t0 = performance.now();
  let timer;
  const late = new Promise((r) => { timer = setTimeout(r, ms, `no answer in ${ms} ms`); });
  const done = Promise.resolve().then(start)
    .then(() => `${Math.round(performance.now() - t0)} ms`, (e) => e.code || e.message);
  const said = await Promise.race([done, late]);
  clearTimeout(timer);
  return `${name}: ${said}`;
}

function connect(host, port, ms) {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port });
    const timer = setTimeout(() => { s.destroy(); reject(new Error(`no answer in ${ms} ms`)); }, ms);
    s.once('connect', () => { clearTimeout(timer); s.destroy(); resolve(); });
    s.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

/** Which step of reaching `host` hangs in THIS process, each tried by itself. One line. */
export async function facts(host, { port = 443, ms = STEP_MS } = {}) {
  let ip = null;
  const steps = await Promise.all([
    step('system name lookup', () => dns.promises.lookup(host), ms),
    step('DNS server asked directly', async () => {
      [ip] = await new dns.promises.Resolver({ timeout: ms, tries: 1 }).resolve4(host);
    }, ms),
    step('async file read', () => fs.promises.stat(os.homedir()), ms),
  ]);
  if (ip) steps.push(await step('connect by address', () => connect(ip, port, ms), ms + 500));
  const open = {};
  for (const r of process.getActiveResourcesInfo()) open[r] = (open[r] || 0) + 1;
  return `${steps.join(', ')}; open: ${Object.entries(open).map(([k, n]) => `${k} ${n}`).join(', ')}`;
}

/** Whether a fresh process reaches `url`: any HTTP answer counts. */
export async function freshProcessReaches(url) {
  try { await run('/usr/bin/curl', ['-s', '-o', '/dev/null', '-m', '5', url], { timeout: 8000 }); return true; }
  catch { return false; }   // the answer itself: then the fault is not this process's
}

async function sampleThreads() {
  if (process.platform !== 'darwin') return '';
  try {
    await run('/usr/bin/sample', [String(process.pid), '1', '-file', SAMPLE], { timeout: 15000 });
    return `; threads in ${SAMPLE}`;
  } catch (e) { return `; threads not sampled (${e.message.split('\n')[0]})`; }
}

function readNote(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) {
    if (e.code !== 'ENOENT') console.error(`[stuck] the last process's note could not be read: ${e.message}`);
    return null;
  }
}

export function leaveNote(why, detail, { file = NOTE, now = Date.now() } = {}) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ at: now, why, detail }));
  } catch (e) { console.error(`[stuck] the note for the next process could not be written: ${e.message}`); }
}

/** At start: report the restart the process before this one made of itself. Once per note. */
export function reportNote({ file = NOTE, log = console, now = Date.now() } = {}) {
  const n = readNote(file);
  if (!n || n.reported) return false;
  log.warn(`[stuck] ${n.why}; restarted\nat ${new Date(n.at).toISOString()}, back after ${Math.round((now - n.at) / 1000)} s; ${n.detail}`);
  // Kept, marked: restartIfStuck reads when the last restart was.
  try { fs.writeFileSync(file, JSON.stringify({ ...n, reported: true })); }
  catch (e) { log.error(`[stuck] the note could not be marked reported: ${e.message}`); }
  return true;
}

/**
 * Called when beats keep failing although the internet answers. Restarts this process only when a fresh one
 * reaches the same host, so an outage at the other end never does. Returns what it decided.
 */
export async function restartIfStuck(url, { file = NOTE, log = console, now = Date.now,
  fresh = freshProcessReaches, look = facts, sample = sampleThreads,
  kill = () => process.kill(process.pid, 'SIGKILL') } = {}) {
  if (!await fresh(url)) return 'not this process';
  const detail = await look(new URL(url).hostname);
  const last = readNote(file);
  if (last && now() - last.at < AGAIN_MS) {
    log.error(`[stuck] requests fail again in this process soon after a restart for it\n${detail}`);
    return 'restarted already';
  }
  const threads = await sample();
  leaveNote('requests failed in this process while a fresh one got through', detail + threads, { file, now: now() });
  // SIGKILL, as in repos.js: process.exit can hang in this state.
  kill();
  return 'restarted';
}
