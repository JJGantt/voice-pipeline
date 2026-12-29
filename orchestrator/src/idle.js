// Parking the Mac's sessions that the Mac only HOSTED.
//
// A session dispatched from the watch, the phone or the ops responder runs here (headless in tmux) and
// is driven entirely from elsewhere. Nobody at the Mac closes it, so without this they pile up. A session the user typed into at the Mac's own keyboard is the user's to close,
// and is never parked by this.
//
// TELLING THE TWO APART. The transcript records a prompt typed at the keyboard and one this
// orchestrator pasted into the tty identically (`promptSource: typed`, `origin: human`), so the
// difference has to come from the sender: every prompt this process puts into a session — the launch
// prompt and every follow-up — is fingerprinted onto the row's `remote_inputs` BEFORE it is sent.
// A human prompt in the transcript that matches none of them was typed here, and stamps `touched_at`,
// which is never cleared. Only prompts after the row's own start count: a resumed or moved session
// carries history written somewhere else.
//
// Anything else that reaches a session the same way the keyboard does is counted as the keyboard —
// Remote Control from the Claude app is one. That errs toward keeping a session, never toward
// closing one the user was using.
//
// Parking is what `end_session` does: the tab goes, the row becomes `evicted`, and the conversation
// stays resumable — a follow-up to a parked session resumes it (the hub and data-layer both send
// `resume_session` for a row that is not live).
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { patchDeskSession, patchDeskSessionIf } from './supabase.js';
import { closeTabForTty } from './applescript.js';
import { codexPrompt, codexSessionOf } from './codex.js';
import { backgroundOf, backgroundHolds, sessionOf } from './discover.js';
import { isIncident } from './incident.js';

const exec = promisify(execFile);

/** What the reaper reaches outside itself; the tests pass their own. */
const real = {
  patchDeskSession, patchDeskSessionIf, closeTabForTty, backgroundOf, sessionOf, codexSessionOf,
  ps: async () => (await exec('ps', ['-Ao', 'pid=,ppid=,command='], { timeout: 10000, maxBuffer: 32 * 1024 * 1024 })).stdout,
};

// How long a hosted session sits idle before it is parked. Resuming costs a launch, not the
// conversation, so this is short.
const IDLE_PARK_MS = parseInt(process.env.IDLE_PARK_MS || String(30 * 60 * 1000), 10);
// Prompts recorded within this of the row's start are the launch prompt arriving, and may land a
// moment before `started` is stamped.
const START_SLACK_MS = 30000;
const MAX_FINGERPRINTS = 100;

/** What identifies a prompt in the transcript: its first line, as handoff.js awaitSubmitted matches. */
export function fingerprint(text) {
  return String(text || '').trim().split(/\r\n|\r|\n/)[0].slice(0, 60);
}

/**
 * Record that this process is about to put `text` into session `row`. Written before the text is
 * sent, so the reaper can never read the prompt in the transcript ahead of its fingerprint.
 */
export async function noteRemoteInput(row, text) {
  const fp = fingerprint(text);
  if (!fp || !row) return;
  const list = [...(row.remote_inputs || []), fp].slice(-MAX_FINGERPRINTS);
  row.remote_inputs = list;
  await patchDeskSession(row.id, { remote_inputs: list });
}

// How far each row's transcript has been read for keyboard prompts: id -> { path, offset }. A restart
// reads each untouched session's transcript once from the start, which is the cost of not storing it.
const scanned = new Map();
// Rows found typed into, held here as well as in `touched_at`: the row a caller passes may have been
// read before that write landed, and this is what stops it being parked regardless.
const touchedIds = new Set();

/** The text of a human prompt record, or null when the record is not one. */
function humanPrompt(r) {
  // A Codex rollout records the user's words as a UserMessage item (codex.js), with no mark of where they came
  // from; the fingerprints decide that, as for Claude.
  const codex = codexPrompt(r);
  if (codex) return codex;
  if (r.type !== 'user' || r.isMeta || r.isSidechain || r.isCompactSummary) return null;
  const c = r.message && r.message.content;
  const text = typeof c === 'string' ? c
    : Array.isArray(c) ? c.filter((p) => p && p.type === 'text').map((p) => p.text).join('\n') : null;
  if (!text) return null;
  // A slash command is recorded as markup rather than as what was typed, so `/rename` sent from the
  // hub would never match its fingerprint. Left out either way; a session is touched by a prompt.
  if (text.startsWith('<command-') || text.startsWith('<local-command')) return null;
  // `typed` and `queued` are prompts submitted in the composer; `<bash-input>` is a `!` command,
  // which only the keyboard sends.
  if (r.promptSource === 'typed' || r.promptSource === 'queued') return text;
  if (text.startsWith('<bash-input>')) return text;
  return null;
}

/**
 * The first prompt in `row`'s transcript, since it started, that this process did not send — its
 * timestamp, or null. Reads only what was appended since the last look.
 */
function keyboardPromptAt(row) {
  const file = row.transcript_path;
  if (!file) return null;
  let s = scanned.get(row.id);
  if (!s || s.path !== file) { s = { path: file, offset: 0 }; scanned.set(row.id, s); }
  let size;
  try { size = fs.statSync(file).size; }
  catch (e) { if (e.code !== 'ENOENT') console.warn('[idle] stat of %s:', file, e.message); return null; }
  if (size <= s.offset) return null;
  const fd = fs.openSync(file, 'r');
  let chunk;
  try {
    const buf = Buffer.alloc(size - s.offset);
    fs.readSync(fd, buf, 0, buf.length, s.offset);
    chunk = buf.toString('utf8');
  } finally { fs.closeSync(fd); }
  // Only whole lines: a record mid-write is read on the next look.
  const end = chunk.lastIndexOf('\n');
  if (end < 0) return null;
  s.offset += Buffer.byteLength(chunk.slice(0, end + 1));
  const since = Date.parse(row.started) - START_SLACK_MS;
  const sent = (row.remote_inputs || []).filter(Boolean);
  for (const line of chunk.slice(0, end).split('\n')) {
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    const text = humanPrompt(r);
    if (!text) continue;
    const at = Date.parse(r.timestamp);
    if (!(at >= since)) continue;
    if (sent.some((fp) => text.includes(fp))) continue;
    return r.timestamp;
  }
  return null;
}

/**
 * Whether a process table (`ps -Ao pid=,ppid=,command=` lines) shows `pid` running a Bash-tool command,
 * often one sent to the background. A tool shell's command line sources the session's shell snapshot
 * (`~/.claude/shell-snapshots/snapshot-…`), the rule pi-desk/commands.js uses. A bare shell child is not
 * enough: Claude Code keeps a `/bin/sh` wrapper around a `git fsmonitor--daemon` under every session for
 * its whole life, and counting that kept every session on the Mac from ever being parked.
 */
export function hasCommand(psOut, pid) {
  return psOut.split('\n').some((l) => {
    const m = l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    return m && Number(m[2]) === pid && m[3].includes('shell-snapshots/snapshot-');
  });
}

/** Whether a process table (`ps -Ao pid=,ppid=,command=` lines) shows `pid`'s parent is a tmux server. */
export function parentIsTmux(psOut, pid) {
  const rows = new Map();
  for (const l of psOut.split('\n')) {
    const m = l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (m) rows.set(Number(m[1]), { ppid: Number(m[2]), cmd: m[3] });
  }
  const parent = rows.get(rows.get(pid)?.ppid);
  return !!parent && /(^|\/)tmux\b/.test(parent.cmd);
}

async function inTmux(pid, io) {
  try {
    return parentIsTmux(await io.ps(), pid);
  } catch (e) {
    // Unknown is treated as on screen: never park on a guess.
    console.warn('[idle] ps for the parent of %s failed:', pid, e.message);
    return false;
  }
}

async function runningCommand(pid, io) {
  try {
    return hasCommand(await io.ps(), pid);
  } catch (e) {
    // Unknown is treated as busy: never park on a guess.
    console.warn('[idle] ps for the shells under %s failed:', pid, e.message);
    return true;
  }
}

/**
 * When a row's session went idle: its last turn boundary, but never before the row's own start. A
 * resumed session's row starts now while its `active_at` is the last turn of the history it inherited
 * (turnBoundary reads it back from the transcript), and measured from that alone it was parked seconds
 * after the resume.
 */
export function idleSince(row) {
  const t = Math.max(Date.parse(row.active_at) || 0, Date.parse(row.started) || 0);
  return t || NaN;
}

/** Whether a session read as idle has started something since: its live record is no longer idle, or its
 *  transcript has grown past the size it was judged at. `shellHung`: it was judged with a background shell
 *  running, so a record that still says only that is no news. */
export function wokeSince(session, transcriptPath, bytes, shellHung = false) {
  if (session && ((session.busy !== false && !(shellHung && session.shell)) || session.waiting)) return true;
  if (!transcriptPath) return false;
  try { return fs.statSync(transcriptPath).size > bytes; }
  catch (e) { if (e.code !== 'ENOENT') console.warn('[idle] stat of %s:', transcriptPath, e.message); return false; }
}

/**
 * One look at a resident row whose process is `proc`. Records a keyboard touch, and parks the
 * session when it is hosted-only and has been idle long enough. Returns true when it parked it.
 */
export async function reapIdle(row, proc, transcriptBytes, io = real) {
  if (!proc || row.status !== 'resident') return false;
  // Only a session on the Mac's screen can be the user's: one running headless in tmux has no keyboard,
  // whatever its row says, so it parks once idle. touched_at on a tmux row is unreliable anyway (a resume
  // this process started is adopted as a resume by hand when its process shows before its row).
  const shown = !(await inTmux(proc.pid, io));
  if (shown) {
    // A session opened by hand at the Mac is the user's by definition.
    if (row.origin === 'adopted') return false;
    if (row.touched_at || touchedIds.has(row.id)) return false;
    const touched = keyboardPromptAt(row);
    if (touched) {
      touchedIds.add(row.id);
      row.touched_at = touched;
      // An incident he answers is listed among his own sessions (data-layer 00424).
      await io.patchDeskSession(row.id, { touched_at: touched, ...(isIncident(row.label) ? { surfaced_at: touched } : {}) });
      console.log(`[idle] ${row.id} was typed into at the Mac — kept until he closes it`);
      return false;
    }
  }

  // Between turns is `idle`, or `shell` (busy null) while a background shell runs on: that one is held below,
  // and only until the shell is judged hung.
  if ((proc.busy !== false && !proc.shell) || proc.waiting) return false;
  const idleFor = Date.now() - idleSince(row);
  if (!(idleFor >= IDLE_PARK_MS)) return false;
  // A background agent or shell is still working for it; parking the session would kill that work,
  // unless it has been quiet so long the work is hung (discover.js BACKGROUND_HUNG_MS).
  const bg = await io.backgroundOf(proc, row.transcript_path);
  const busyUnder = bg.bg_shell || bg.bg_agents || await runningCommand(proc.pid, io);
  if (busyUnder && backgroundHolds(idleFor)) return false;
  // The mirror has to hold the whole conversation, or a resume on the other machine starts short.
  // (A Codex rollout is never mirrored, and resumes only here.)
  if (row.claude_session_id && row.agent !== 'codex' && (row.mirror_offset || 0) < transcriptBytes) return false;
  if (busyUnder) {
    console.error(`[idle] parking a session with background work still running after ${Math.round(idleFor / 3600000)}h quiet (hung); its result will not reach the session\n${row.id}: ` +
      `${(bg.bg_shells || []).concat(bg.bg_agents || []).join('; ') || 'a Bash tool shell'}`);
  }

  // Everything above was read when the tick began, and a follow-up can have started a turn since.
  const now = row.agent === 'codex' ? io.codexSessionOf(proc.pid) : io.sessionOf(proc.pid);
  if (wokeSince(now, row.transcript_path, transcriptBytes, !!proc.shell)) return false;

  await io.closeTabForTty(row.tty);
  const status = row.claude_session_id ? 'evicted' : 'ended';
  // Only while the row is still this machine's: closing takes seconds, and one handed to another machine
  // meanwhile reads `transferred`, which must stand.
  await io.patchDeskSessionIf(row.id, 'resident', { status, ended: new Date().toISOString(), working: false });
  row.status = status;
  scanned.delete(row.id);
  console.log(`[idle] parked ${row.id} (${row.label || row.repo}) — idle ${Math.round(idleFor / 60000)}m${shown ? ', never used at the Mac' : ', in the background'}`);
  return true;
}
