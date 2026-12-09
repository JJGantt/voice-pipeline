// Session lifecycle for the Pi: residency, eviction, resume, and the queue behind them.
//
// THE TWO LIMITS ARE DIFFERENT, and conflating them is the mistake this module exists to avoid.
// An idle session costs no CPU at all — measured at 00:00:00 of CPU time across 17 minutes of wall
// clock — but holds ~334MB permanently on a 4GB machine. So:
//
//   RESIDENT_MAX  is a MEMORY bound: how many sessions may exist at once.
//   WORKING_MAX   is a CPU bound:    how many may be mid-turn at once.
//
// Holding a finished session resident is nearly free and is usually what you want, because evicting
// it and resuming later costs tokens (a resume re-sends the conversation). Eviction is therefore a
// last resort, taken only when a new session needs a slot.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { awaitSession, sessionOf } from '../orchestrator/src/discover.js';
import { awaitCodexSession } from '../orchestrator/src/codex.js';
import { typeable, transcriptSize, awaitSubmitted, awaitTranscript } from '../orchestrator/src/handoff.js';
import { expectPrompt } from '../orchestrator/src/sessionWatch.js';
import { stopTurn } from '../orchestrator/src/interrupt.js';
import { removeSessionCgroup } from './cgroups.js';
import { loadTmuxBuffer } from '../orchestrator/src/tmux.js';

const exec = promisify(execFile);

// Reading transcripts is not Pi-specific — the Mac's consumer needs the same idle signal and the
// same final reply — so it lives in one place and is re-exported here for this module's callers.
export { readTail } from '../orchestrator/src/transcripts.js';

// What a pane's foreground command says about which agent is in it.
const AGENT_OF = { claude: 'claude', codex: 'codex', node: 'codex' };

/**
 * The conversation a live pane is in, from whichever agent runs there, waiting a few seconds for a
 * process that has only just started. Null when it has not written its record (Claude) or opened its
 * rollout (Codex) yet.
 */
export function awaitPaneSession(pane, timeoutMs = 15000) {
  return pane.agent === 'codex' ? awaitCodexSession(pane.pid, timeoutMs) : awaitSession(pane.pid, timeoutMs);
}

/** tmux sessions this daemon owns, whether an agent process is actually inside each, and which agent. */
export async function liveSessions() {
  let names = [];
  try {
    // session_created is the ONE authoritative start time. The database row's `started` is not: a row
    // can be deleted and recreated, which resets it to now and then wrongly excludes the session's own
    // (older) transcript from adoption. tmux knows when the session actually began.
    // Space-separated, not tab: tmux 3.3 (Debian bookworm, the Fly image) prints a tab in a format as
    // `_`, which glued the two fields into one name. Neither field can contain a space.
    const { stdout } = await exec('tmux', ['list-sessions', '-F', '#{session_name} #{session_created}'], { timeout: 10000 });
    names = stdout.split('\n').map((l) => l.trim()).filter(Boolean)
      .map((l) => { const [n, c] = l.split(' '); return { n, created: Number(c) * 1000 || 0 }; })
      .filter((x) => x.n.startsWith('hub-'));
  } catch (e) {
    // No server running is a valid state, not an error.
    if (!/no server running|error connecting/i.test(String(e.stderr || ''))) console.error('[pi-desk] tmux list-sessions failed:', e.message);
    return [];
  }

  const out = [];
  for (const { n: name, created } of names) {
    let alive = false, pid = null, agent = null;
    try {
      const { stdout: panes } = await exec('tmux', ['list-panes', '-t', name, '-F', '#{pane_current_command} #{pane_pid}'], { timeout: 10000 });
      // tmux keeps the shell alive after claude exits, so "the session exists" is a different
      // question from "claude is in it". Only the latter counts as live. launch.sh `exec`s claude, so
      // the pane's own process IS claude — the pid its session record is filed under.
      // A Codex session (launch-codex.sh) shows as `node`: `codex` is a node wrapper around the native
      // binary, and the wrapper is what the launcher exec'd. codex.js finds the rollout under it.
      const hit = panes.split('\n').map((l) => l.trim().split(' ')).find(([c]) => AGENT_OF[c]);
      if (hit) { alive = true; pid = Number(hit[1]) || null; agent = AGENT_OF[hit[0]]; }
    } catch (e) {
      // The session ending between the two calls is the normal way to get here.
      if (!/can't find session|no server running|error connecting/i.test(String(e.stderr || ''))) {
        console.warn('[pi-desk] tmux list-panes for %s failed:', name, e.message);
      }
      alive = false;
    }
    out.push({ name, alive, created, pid, agent });
  }
  return out;
}

/**
 * Type into a session that is already running, and return only once it has been SUBMITTED.
 *
 * Pasted with tmux's own bracketed paste (`paste-buffer -p`), then Enter as a separate keypress. The
 * markers tell Claude Code exactly where the text ends, so the Enter cannot be read as part of it —
 * `send-keys <text>` gave no such boundary, and it also read a message that happened to be a key name
 * ("Enter", "Up", "C-c") as that key. `-r` keeps line breaks as line breaks rather than returns, so
 * nothing submits early if the markers are ever not honoured.
 *
 * What is pasted is `typeable` (handoff.js, shared with the Mac).
 *
 * The transcript is the receipt (`awaitSubmitted`). Typing reports nothing, and on 2026-09-28 three
 * follow-ups were logged here as "sent" while two sat in the composer and one vanished; nothing reached
 * the conversation. Unconfirmed, it presses Enter once more — the case where the return was taken as a
 * line break — and if that does not submit it either, it throws, so the command is recorded as failed
 * and dead-lettered with the user's words instead of reported as delivered.
 *
 * A session busy mid-turn needs no waiting: Claude Code queues a submitted message and writes it to the
 * transcript at once. A session blocked on a permission prompt is refused, because the keys would go to
 * the dialog and the Enter would answer it. The drain loop runs commands one at a time and this does not
 * return until the message is confirmed, which is what serialises two messages to one session.
 */
export async function typeInto(target, text, { expect = null, cmd = null } = {}) {
  const pane = (await liveSessions()).find((l) => l.name === target && l.alive);
  if (!pane?.pid) throw new Error(`${target} is not running`);
  // A session launched a moment ago may not have written its record yet; it does within a second.
  const s = await awaitPaneSession(pane);
  if (!s) throw new Error(`${target} has no ${pane.agent === 'codex' ? 'Codex rollout open' : 'Claude Code session record'} — it has not started`);
  if (s.waiting) throw new Error(`${target} is waiting on a ${s.waiting} — not typing into it`);

  // A session still starting drops what is typed into it (handoff.js `awaitTranscript`).
  if (pane.agent !== 'codex') await awaitTranscript(s.transcriptPath);
  const from = transcriptSize(s.transcriptPath);
  // The id the watcher stamps on the prompt these words become (sessionWatch.js `expectPrompt`).
  if (cmd) expectPrompt(target, text, cmd);
  const line = typeable(text);
  const buf = `pd-${target}`;
  await loadTmuxBuffer([], buf, line, { env: process.env });
  await exec('tmux', ['paste-buffer', '-p', '-r', '-d', '-b', buf, '-t', target], { timeout: 10000 });
  await new Promise((r) => setTimeout(r, 300));
  await exec('tmux', ['send-keys', '-t', target, 'Enter'], { timeout: 10000 });
  const want = expect || line;
  if (await awaitSubmitted(s.transcriptPath, from, want)) return `sent ${text.length} chars to ${target}`;

  await exec('tmux', ['send-keys', '-t', target, 'Enter'], { timeout: 10000 });
  if (await awaitSubmitted(s.transcriptPath, from, want)) {
    return `sent ${text.length} chars to ${target} (on a second Enter)`;
  }
  throw new Error(`typed into ${target} but it never reached the transcript — likely sitting unsent in the composer`);
}

/**
 * Stop the turn a session is running: the Esc key, which is what Esc at the keyboard does — what was
 * queued behind it runs next, otherwise it waits (orchestrator interrupt.js, which also says why a
 * composer left holding the interrupted prompt is cleared with Ctrl-C).
 */
export async function interruptPane(target) {
  const pane = (await liveSessions()).find((l) => l.name === target && l.alive);
  if (!pane?.pid) throw new Error(`${target} is not running`);
  if (pane.agent === 'codex') throw new Error('stopping a turn works on Claude sessions only');
  const keys = (k) => exec('tmux', ['send-keys', '-t', target, k], { timeout: 10000 });
  return stopTurn(target, {
    session: await awaitPaneSession(pane, 3000),
    state: () => sessionOf(pane.pid),
    press: () => keys('Escape'),
    screen: async () => (await exec('tmux', ['capture-pane', '-p', '-t', target], { timeout: 10000 })).stdout,
    clear: () => keys('C-c'),
  });
}

/**
 * Close a session so it can be resumed later.
 *
 * Sends the shell's own exit path rather than `tmux kill-session`, which is a SIGKILL: a hard kill
 * during a tool call can leave a repo half-edited and may lose whatever the transcript had not yet
 * flushed. C-c interrupts anything in flight, then the session is asked to end; the kill is only a
 * backstop for a process that ignores both.
 */
export async function evict(name) {
  const pid = (await liveSessions()).find((l) => l.name === name)?.pid;
  try {
    await exec('tmux', ['send-keys', '-t', name, 'C-c'], { timeout: 10000 });
    await new Promise((r) => setTimeout(r, 800));
    await exec('tmux', ['send-keys', '-t', name, '/exit', 'Enter'], { timeout: 10000 });
    await new Promise((r) => setTimeout(r, 2500));
  } catch (e) {
    // Falls through to the kill below.
    if (!/can't find session|no server running|error connecting/i.test(String(e.stderr || ''))) {
      console.warn('[pi-desk] asking %s to exit failed, killing it:', name, e.message);
    }
  }
  try { await exec('tmux', ['kill-session', '-t', name], { timeout: 10000 }); } catch {}
  // Return only once claude has actually exited: the caller measures the memory this freed, or flushes
  // the transcript it was writing, and neither is true while the process is still winding down.
  if (pid) await exited(pid);
  // Whatever the session started and left running — a Python job, a dev server, a `flyctl agent` —
  // goes with it. Without this they stayed resident for days after the session was gone.
  await removeSessionCgroup(name);
}

/** Resolves once `pid` is gone, or after `ms` regardless. */
async function exited(pid, ms = 10000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    try { process.kill(pid, 0); } catch { return; }
  }
}

/**
 * Which resident session to evict to make room, or null if none may be.
 *
 * RECENCY, and nothing else. The least recently active session goes first.
 *
 * This used to sort by transcript size — cheapest to resume, since resuming re-sends the
 * conversation. That optimised for the wrong thing and cost a live session: a short transcript is
 * usually the conversation just started, and a long one is usually an old finished job, so
 * "cheapest to restore" and "least likely to be wanted" point in opposite directions. A ten-hour-old
 * session that had said its work was deployed was protected, and the one the user was mid-conversation
 * with was killed, because it was 66KB smaller.
 *
 * Never a working one either, nor one with a background agent or shell running — that check remains, but it is weak on its own: `working` means a turn
 * is in flight, and between a reply and the next message a live conversation is indistinguishable
 * from an abandoned one. Recency is what actually separates them.
 */
export function pickEviction(residents) {
  const idle = residents.filter((r) => !r.working && !r.background);
  if (!idle.length) return null;
  return idle.slice().sort((a, b) => (a.lastActivity || 0) - (b.lastActivity || 0))[0];
}
