// Claude Code's per-conversation scratch directories, cleared once the conversation stops running.
//
// Every session gets /tmp/claude-<uid>/<project>/<conversation id>/ for temporary work, and Claude Code
// never removes it. On the Pi /tmp is tmpfs, so whatever a session leaves there is RAM, and an idle
// tmpfs page goes to zram swap — which memoryPressure() counts. One session's re-transcription test
// (a 630MB Whisper model plus a venv) held swap over MAX_SWAP_PCT for two days after it ended, and
// every session sent to the Pi in that time queued and never launched.
//
// A conversation is running when a live process's own record (~/.claude/sessions/<pid>.json, the
// same record discover.js reads) names it. The record's existence is not enough: a process killed
// hard leaves its file behind, so the pid is checked against /proc, and against the record's
// `procStart` so a recycled pid does not keep a dead conversation's directory.
//
// A parked session loses its scratch directory and gets a fresh one on resume. Scratch is temporary
// by contract; holding it for a resume that may never come is the failure this exists to prevent.
//
// The scratchpad itself is at /tmp/claude-<uid>/s/<12 digits>/, a number nothing on disk ties to a
// conversation. So those go by use instead: one nothing has written for SCRATCHPAD_IDLE_MS and no
// process has open or is working in, the rule the Mac's disk-watch uses.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SESSIONS_DIR = path.join(os.homedir(), '.claude', 'sessions');
const SCRATCH_ROOT = path.join(os.tmpdir(), `claude-${process.getuid()}`);
const SCRATCHPADS = 's';
const SCRATCHPAD = /^\d{12}$/;
const SCRATCHPAD_IDLE_MS = 6 * 3600 * 1000;
const CONVERSATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Whether `pid` is running and is the process the record was written by. */
function running(pid, procStart) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // Fields after the command name (which can contain spaces) start at field 3; starttime is 22.
    const starttime = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    return procStart == null || String(procStart) === starttime;
  } catch { return false; }
}

/** Conversation ids some live process is in; null when that cannot be read (then nothing is cleared). */
function liveConversations() {
  let files;
  try { files = fs.readdirSync(SESSIONS_DIR); }
  catch (e) { if (e.code !== 'ENOENT') console.error('[pi-desk] scratch: reading %s:', SESSIONS_DIR, e.message); return null; }
  const live = new Set();
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    let d;
    try { d = JSON.parse(fs.readFileSync(path.join(SESSIONS_DIR, f), 'utf8')); } catch { continue; }
    if (typeof d.sessionId === 'string' && running(d.pid, d.procStart)) live.add(d.sessionId);
  }
  return live;
}

/** The latest write to `p` or to anything under it, in ms. */
function newestWrite(p) {
  const st = fs.lstatSync(p);
  let newest = st.mtimeMs;
  if (st.isDirectory()) for (const name of fs.readdirSync(p)) newest = Math.max(newest, newestWrite(path.join(p, name)));
  return newest;
}

/** Every path a process of this user has open or is working in. */
function pathsInUse() {
  const used = [];
  for (const pid of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(pid)) continue;
    const links = [`/proc/${pid}/cwd`];
    // Another user's process, or one that exited while listing.
    try { for (const fd of fs.readdirSync(`/proc/${pid}/fd`)) links.push(`/proc/${pid}/fd/${fd}`); } catch { /* as above */ }
    for (const l of links) { try { used.push(fs.readlinkSync(l)); } catch { /* as above */ } }
  }
  return used;
}

/** Clears the scratchpads under `root` nobody is using. Returns the names cleared. */
export function sweepScratchpads(root = path.join(SCRATCH_ROOT, SCRATCHPADS), { now = Date.now(), inUse = pathsInUse } = {}) {
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }); }
  catch (e) { if (e.code !== 'ENOENT') console.error('[pi-desk] scratch: reading %s:', root, e.message); return []; }
  const idle = entries.filter((e) => {
    if (!e.isDirectory() || !SCRATCHPAD.test(e.name)) return false;
    try { return now - newestWrite(path.join(root, e.name)) > SCRATCHPAD_IDLE_MS; }
    catch (err) { if (err.code !== 'ENOENT') console.error('[pi-desk] scratch:', err.message); return false; }
  });
  if (!idle.length) return [];
  let used;
  try { used = inUse(); }
  catch (e) { console.error('[pi-desk] scratch: listing open files:', e.message); return []; }
  const gone = [];
  for (const { name } of idle) {
    const dir = path.join(root, name);
    if (used.some((u) => u === dir || u.startsWith(dir + path.sep))) continue;
    try { fs.rmSync(dir, { recursive: true, force: true }); gone.push(name); }
    catch (err) { console.error('[pi-desk] scratch:', err.message); }
  }
  if (gone.length) console.log(`[pi-desk] cleared ${gone.length} idle scratchpad(s)`);
  return gone;
}

export function sweepScratch() {
  sweepScratchpads();
  const live = liveConversations();
  if (!live) return;
  let projects;
  try { projects = fs.readdirSync(SCRATCH_ROOT, { withFileTypes: true }); }
  catch (e) { if (e.code !== 'ENOENT') console.error('[pi-desk] scratch: reading %s:', SCRATCH_ROOT, e.message); return; }
  for (const p of projects) {
    if (!p.isDirectory() || p.name === SCRATCHPADS) continue;
    const dir = path.join(SCRATCH_ROOT, p.name);
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (e) { if (e.code !== 'ENOENT') console.error('[pi-desk] scratch: reading %s:', dir, e.message); continue; }
    for (const e of entries) {
      if (!e.isDirectory() || !CONVERSATION.test(e.name) || live.has(e.name)) continue;
      try {
        fs.rmSync(path.join(dir, e.name), { recursive: true, force: true });
        console.log(`[pi-desk] cleared scratch of ended conversation ${e.name.slice(0, 8)} (${p.name})`);
      } catch (err) { console.error('[pi-desk] scratch:', err.message); }
    }
  }
}
