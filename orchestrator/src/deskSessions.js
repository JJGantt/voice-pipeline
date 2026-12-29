// What the Mac's sessions are doing — published on a tick, the way the Pi publishes its own. Both
// the ones dispatched to it and the ones opened by hand (see `adopt` below).
//
// The Mac does NOT get the Pi's residency caps: those exist because a headless 4GB machine has to
// decide what to close under memory pressure. What it does get is the idle reaper (idle.js), which
// parks a session the Mac only hosted — dispatched and never typed into at the keyboard — once it
// has sat idle; a session the user used at the Mac stays until the user closes it. Beyond that it needs the facts
// every surface reads:
//
//   1. IS IT STILL UP. A row that claims to be running for ever keeps a closed session on the wall and
//      in the numbering, looking exactly like a live one.
//   2. WHICH CONVERSATION IT IS. Read from the process's own record (discover.js), so a row follows a
//      `/clear` exactly and can never report another session's words.
//   3. WHAT IT LAST SAID, AND WHEN IT LAST DID ANYTHING. The final message of a turn, and the turn
//      boundary (`active_at`) every surface orders and focuses by.
//
// A row belongs to a PROCESS (`pid`), not to a Terminal tab. A tab outlives the process inside it, and
// a later `claude` typed into the same tab is a different session. Keyed by tab, a row closed the day
// before was kept "running" by the next session opened in its tab, which then never got a row of its
// own.
import { config } from './config.js';
import { deskSession, deskSessionsFor, deskRowsOf, patchDeskSession, patchDeskSessionIf, upsertDeskSession, residentElsewhere,
         insertCommand, sb } from './supabase.js';
import { reportUncarried } from './undelivered.js';
import { movedTo, RESTARTED_MARKER, lostBackgroundReport } from './route.js';
import { sweepStashedPrompts } from './handoff.js';
import { claudeProcesses } from './discover.js';
import { mirrorUp, mirrorReset, mirroredTo } from './mirror.js';
import { readTail, turnBoundary, TEXT_MAX } from './transcripts.js';
import { syncSessionWatch, watchTranscript, reportTurnEnd } from './sessionWatch.js';
import { relayFirstReply } from './relay.js';
import { dueMove } from './movednote.js';
import { reapIdle } from './idle.js';
import { closeHuskForTty, closeTabForTty } from './applescript.js';
import { sessionOf, backgroundOf } from './discover.js';
import { liveCodexSessions, codexSessionOf } from './codex.js';
import fs from 'node:fs';
import { streak } from './streak.js';
import { markTurnStart } from './turnStart.js';

/** Everything the tick reaches outside this file; the tests pass their own. `run.startup` holds until the
 *  first tick has completed: see the restart case in reconcile. */
const real = {
  deskSession, deskSessionsFor, deskRowsOf, patchDeskSession, patchDeskSessionIf, upsertDeskSession, residentElsewhere,
  insertCommand, reportUncarried, sweepStashedPrompts, claudeProcesses, liveCodexSessions, sessionOf, codexSessionOf,
  backgroundOf, mirrorUp, mirrorReset, syncSessionWatch, reportTurnEnd, relayFirstReply, reapIdle,
  closeHuskForTty, closeTabForTty, tickSoon: () => tickSoon(),
  run: { startup: true },
};

// A tab is opened, the shell starts, then claude starts. Ending a session that is still coming up
// would delete a job the instant it was dispatched.
const LAUNCH_GRACE_S = 90;
// A dispatched row is written as its tab opens, and claude can come up a moment either side of that.
const START_SLACK_MS = 30000;
// How long after a turn ends the tick re-reads the session for what it left running in the background.
const BACKGROUND_SETTLE_MS = 1500;

// Launches in flight (commands.js). Between a tab opening and its row being written, the new claude
// looks exactly like a session nobody dispatched, and adopting it then would give one session two rows.
// A launch that ENDS while a tick is running is just as unsafe: the tick read its rows before the new
// row existed, so the new process still looks unowned, and `adopt` revives the conversation's older
// parked row onto it — two resident rows on one process. So every begin and end bumps a generation,
// and a tick adopts only when no launch is in flight and none began or ended since it read its rows.
let launching = 0;
let launchGen = 0;
export function beginLaunch() { launching++; launchGen++; }
export function endLaunch() { launching = Math.max(0, launching - 1); launchGen++; }
/** Taken before a tick reads its rows; `mayAdopt` says whether they still cover every launch. */
export function launchSnapshot() { return launchGen; }

// Work waiting on a session's turn to end (commands.js: a session asked to move onto or off the screen
// mid-turn, which needs a restart the turn would not survive). Run once, after the turn-end patch.
const afterTurn = new Map();   // session id -> fn
export function onTurnEnd(id, fn) { afterTurn.set(id, fn); }
function runAfterTurn(id) {
  const fn = afterTurn.get(id);
  if (!fn) return false;
  afterTurn.delete(id);
  Promise.resolve().then(fn).catch((e) => console.error(`[desk-sessions] after the turn of ${id}:`, e.message));
  return true;
}
export function mayAdopt(snapshot) { return launching === 0 && launchGen === snapshot; }

// Mirror upload failures per row: when the streak started and whether it has been raised yet.
const mirrorFailing = new Map();
const MIRROR_FAIL_RAISE_MS = 5 * 60 * 1000;
// Rows already reported for a turn in flight with no transcript on disk.
const missingTranscript = new Set();
const MISSING_TRANSCRIPT_GRACE_MS = 15 * 1000;
// Same for the row patch in tick(). The patch is re-derived from the row against reality on every
// tick, so a write that fails (a Supabase gateway 502) is simply made again 30s later; only a streak
// that outlasts this is an incident, raised once.
const patchFailing = new Map();
const listStreak = streak('[desk-sessions] list');
const PATCH_FAIL_RAISE_MS = 5 * 60 * 1000;
// The hub-thread relay. Both callers fire on every finished turn the tick or the watcher sees, and the
// tick re-runs it until the reply is in, so a single failure heals itself; a streak per session is the
// error. Per session, because a relay that succeeds for one says nothing about another that is failing.
const relayStreaks = new Map();
function relay(id, tail, io) {
  let s = relayStreaks.get(id);
  if (!s) relayStreaks.set(id, (s = streak(`[desk-sessions] relay ${id}`)));
  io.relayFirstReply(id, tail).then(() => { relayStreaks.delete(id); }, (e) => s.fail(e));
}

const ms = (t) => (t ? new Date(t).getTime() : 0);

/**
 * Is `p` the process this row was started for? Its start has to fall where the row's does, which is
 * what separates the session a row was written for from a later `claude` in the same tab — and from a
 * pid the system has since handed to a new process.
 */
function startedWith(row, p) {
  const t0 = ms(row.started);
  return p.startedAt >= t0 - START_SLACK_MS && p.startedAt <= t0 + LAUNCH_GRACE_S * 1000;
}

/**
 * Whether a row with no process found is still coming up: a `claude` that started with it is on its
 * tab but has not written its session record yet. Ending it then deletes a job that is about to start,
 * and the same process is later adopted as a new, unnamed row (load ~100 on the Mac took 3.5 minutes).
 */
export function comingUp(row, starting) {
  return (starting || []).some((p) => p.tty === row.tty && startedWith(row, p));
}

/** The process a running row belongs to, or null when it has exited. */
function processOf(row, live, byPid, claimed) {
  if (row.pid) {
    const p = byPid.get(row.pid);
    return p && p.agent === (row.agent || 'claude') && startedWith(row, p) ? p : null;
  }
  // Not recorded yet: a dispatch whose claude is still coming up, or a row from before rows carried a
  // pid. Its process is the claude on its tab that started with it.
  return live.find((p) => p.tty === row.tty && !claimed.has(p.pid) && startedWith(row, p)) || null;
}

/**
 * A session nothing dispatched — the user opened it by hand. It joins the same table and gets the same
 * treatment, and never touches `desk_focus`: a session appearing is not the user choosing to talk to it.
 */
/**
 * What to call a session nobody has named yet: the terminal it is in and when it opened.
 *
 * Both are things the user can act on — the tty is how the window is found and the time is how two on the
 * same tty are told apart. Deliberately not a guess at what the session is FOR: it has not said
 * anything yet, so any such guess would be invented.
 */
function placeholderLabel(tty, startedAt) {
  const where = String(tty || '').split('/').pop() || 'tty';
  const when = new Date(startedAt || Date.now())
    .toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' });
  return `${where} · ${when}`;
}

// Sessions already reported as moved away while this Mac was gone, so each is reported once.
const fenced = new Set();

// Conversations this Mac is handing over itself (commands.js transfer_session). Their row is marked
// transferred BEFORE the tab is closed, so for a few seconds a tick sees a live process whose row says
// it moved; adopting it would fence it and report a move this machine made on purpose as one made while
// it was away. Held a little past the handover, until the process has surely exited.
const handingOver = new Map();
const HANDOVER_HOLD_MS = 30_000;
export function beginHandover(claudeId) {
  if (!claudeId) return () => {};
  const n = (handingOver.get(claudeId) || 0) + 1;
  handingOver.set(claudeId, n);
  return () => setTimeout(() => {
    const left = (handingOver.get(claudeId) || 1) - 1;
    if (left > 0) handingOver.set(claudeId, left); else handingOver.delete(claudeId);
  }, HANDOVER_HOLD_MS).unref?.();
}

/**
 * Close the tab of a session another machine has taken over (contract §5): it was moved while this
 * Mac was asleep or unreachable, and two processes on one conversation diverge. The row is not
 * written back to resident.
 */
async function fence(id, tty, where, { row = null, file = null, startedAt = 0 } = {}, io = real) {
  if (!fenced.has(id)) {
    fenced.add(id);
    console.error(`[desk-sessions] ${id} was moved to ${where} while this machine was away; closed the local copy`);
    // Words this copy took that never went up are in no other: whatever the move did not carry is reported.
    if (row?.claude_session_id && file) {
      io.reportUncarried({ sb, name: id, row, file, startedAt, where, label: 'desk-sessions',
                        offset: Math.max(row.mirror_offset || 0, mirroredTo(row.claude_session_id)) });
    }
  }
  if (tty) await io.closeTabForTty(tty);
}

const adoptedPids = new Map();        // pid -> conversation this process adopted it as
const readoptReported = new Set();    // pids whose repeat adoption has been reported

async function adopt(s, elsewhere, io) {
  if (handingOver.has(s.claudeId)) return;   // this Mac is closing it itself, after moving it
  const base = `mac-${s.claudeId.slice(0, 8)}`;
  // Only this conversation's rows and the id it would take: the tick reads just the resident rows.
  const rows = await io.deskRowsOf('desk', s.claudeId, base);
  const tail = readTail(s.transcriptPath);
  const startedIso = new Date(s.startedAt).toISOString();
  // A conversation can have several rows (each resume or move writes one); the latest is the one it
  // is running as now, and an older evicted row must not be revived or named in its place.
  const existing = rows.filter((r) => r.claude_session_id === s.claudeId)
    .sort((a, b) => ms(b.started) - ms(a.started))[0];
  // A process left running from before its session was moved elsewhere is closed, not revived. One
  // started after the move is a resume by hand, and is the user's.
  const where = movedTo(existing || { claude_session_id: s.claudeId, status: null }, elsewhere, s.startedAt);
  if (where) return fence(existing?.id || `mac-${s.claudeId.slice(0, 8)}`, s.tty, where,
                          { row: existing, file: s.transcriptPath, startedAt: s.startedAt }, io);
  if (existing) {
    // The same conversation running again — `claude --resume` by hand, in a new tab. Revive the row
    // rather than making a second one: its label, its origin and its history are still right.
    // Resumed at the keyboard, so it is the user's now whatever opened it first: never parked by idle.js.
    // A close or a move asked for in a process that has since died is not this process's.
    const stale = (at) => at && ms(at) < s.startedAt;
    await io.patchDeskSession(existing.id, { status: 'resident', ended: null,
                                          ...(stale(existing.close_after_turn) ? { close_after_turn: null } : {}),
                                          ...(stale(existing.move_after_turn?.at) ? { move_after_turn: null } : {}),
                                          tty: s.tty, pid: s.pid,
                                          started: startedIso, transcript_path: s.transcriptPath,
                                          touched_at: existing.touched_at || startedIso,
                                          last_seen: new Date().toISOString() });
    console.log(`[desk-sessions] ${existing.id} is running again (${s.tty})`);
    return;
  }
  // Named after the conversation, which a `/clear` elsewhere can leave recorded on another row — so a
  // taken id gets the pid on the end rather than overwriting whichever row already holds it.
  const id = rows.some((r) => r.id === base) ? `${base}-${s.pid}` : base;
  // A process this host already adopted has a row, so the tick should have claimed it. Adopting it again
  // means the tick's read is missing rows it wrote (a failed filter, a row that never landed), and the session is
  // then neither watched nor reported — its replies never reach the hub's thread. Once per process.
  if (adoptedPids.get(s.pid) === s.claudeId && !readoptReported.has(s.pid)) {
    readoptReported.add(s.pid);
    console.error(`[desk-sessions] ${s.tty} (pid ${s.pid}, conversation ${s.claudeId.slice(0, 8)}) adopted again: the tick's rows do not include the row it was adopted as`);
  }
  adoptedPids.set(s.pid, s.claudeId);
  await io.upsertDeskSession({
    id, worker: 'desk', repo: s.repo, status: 'resident', origin: 'adopted',
    tty: s.tty, pid: s.pid, transcript_path: s.transcriptPath, claude_session_id: s.claudeId,
    // Claude Code's own name for the conversation. A dispatched session gets a label written by
    // the router; this is the only description one nobody dispatched ever has.
    //
    // PLACEHOLDER RATHER THAN NULL. Claude Code does not generate a title until the first exchange
    // finishes, so a session opened by hand has no name for its whole first turn — and none ever if
    // it is opened and abandoned, which is what a dozen rows in the list were. A null label left
    // every surface falling back to the repo, so they read `root (root on the Mac)`: the working
    // directory wearing a name's place. Where and when it started is at least true and identifies
    // the window.
    //
    // Safe to write because the tick REPLACES it: `named` prefers a typed custom-title, then Claude
    // Code's generated one, and overwrites the label the moment either appears. The placeholder only
    // ever survives on a session that never said anything.
    label: tail.title ? tail.title.slice(0, 60) : placeholderLabel(s.tty, s.startedAt),
    started: startedIso,
    working: s.busy ?? tail.working, last_reply: tail.lastReply ? tail.lastReply.slice(0, TEXT_MAX) : null,
    last_prompt: tail.lastPrompt ? tail.lastPrompt.slice(0, TEXT_MAX) : null,
    reply_at: tail.replyAt || null,
    active_at: turnBoundary(s, tail, startedIso),
  });
  console.log(`[desk-sessions] adopted ${s.repo} in ${s.tty} (${tail.title || 'untitled'})`);
}

// Postgres and JS spell the same instant differently (`+00:00` vs `Z`, microseconds), so timestamps
// are compared as instants and never as strings.
const TS_FIELDS = new Set(['reply_at', 'active_at', 'ended', 'mirror_at', 'last_seen']);
const unchanged = (field, next, current) =>
  (TS_FIELDS.has(field) ? ms(next) === ms(current)
    : Array.isArray(next) || Array.isArray(current) ? JSON.stringify(next ?? null) === JSON.stringify(current ?? null)
    : (next ?? null) === (current ?? null));

// `last_seen` is a clock reading, not news. Its only consumer is pi-desk's retention sweep over PARKED
// rows, whose stamp freezes at eviction anyway, and every list surface orders by `active_at` and
// explicitly refuses `last_seen` because a per-tick touch reshuffles the list. So it rides along with a
// real change, or is refreshed on this much slower cadence, and is never a reason to write on its own.
const LAST_SEEN_REFRESH_MS = 10 * 60 * 1000;

/** What of `patch` the row does not already say. Compared against the row as it was READ. */
function realChanges(before, patch) {
  const out = {};
  for (const [k, v] of Object.entries(patch)) {
    if (k === 'last_seen') continue;
    if (!unchanged(k, v, before[k])) out[k] = v;
  }
  return out;
}

/** Bring one row in line with its process. Answers true when the session is on its way out (closed, moving,
 *  or restarting onto the screen), so the reaper leaves it alone. */
async function reconcile(row, proc, startup, starting, io) {
  const alive = !!proc;
  const ageS = (Date.now() - ms(row.started)) / 1000;
  // Snapshot BEFORE anything below mutates `row` — the rebind path and the close path both write back
  // into it, and a change compared against an already-mutated row reads as no change and is then never
  // persisted.
  const before = { ...row };
  const patch = { last_seen: new Date().toISOString() };
  let resumeAfter = false;   // found gone mid-turn on the first tick: resumed once the row says parked

  if (proc) {
    if (row.pid !== proc.pid) patch.pid = proc.pid;
    // The conversation the process is in NOW — `/clear` starts a new one inside the same process.
    // A Codex process before its first turn has no conversation yet: nothing to bind, and not a rebind.
    if (proc.claudeId && proc.claudeId !== row.claude_session_id) {
      patch.claude_session_id = proc.claudeId;
      patch.transcript_path = proc.transcriptPath;
      // The mirror is keyed by conversation id, so a new one is a new upload from zero.
      patch.mirror_offset = 0;
      // What the old conversation last said is not what this one said: read afresh below, or blank.
      patch.last_reply = null;
      patch.last_prompt = null;
      patch.reply_at = null;
      // The OLD conversation's uploaded parts are unreachable the moment this row names the new one —
      // the mirror is keyed by conversation id, and nothing else refers to it. Throw them away here or
      // they stay in the bucket for ever: retention cannot reach them, because the row it eventually
      // sweeps names a different conversation by then.
      if (row.claude_session_id) {
        io.mirrorReset(row.claude_session_id)
          .catch((e) => console.error('[desk-sessions] mirror reset on rebind:', e.message));
      }
      Object.assign(row, { claude_session_id: proc.claudeId, transcript_path: proc.transcriptPath, mirror_offset: 0,
                           last_reply: null, last_prompt: null, reply_at: null });
      console.log(`[desk-sessions] ${row.id} is in conversation ${proc.claudeId.slice(0, 8)} now`);
    } else if (proc.transcriptPath && proc.transcriptPath !== row.transcript_path) {
      // Same conversation, but the row names a file that is not where Claude Code writes it.
      patch.transcript_path = proc.transcriptPath;
      row.transcript_path = proc.transcriptPath;
    }
  }

  const tail = row.transcript_path ? readTail(row.transcript_path) : null;
  // A turn in flight has already written its prompt to the transcript. If the file this row names is
  // not there, every reader (replies, the mirror, the hub's thread view) sees an empty session and
  // nothing else fails, so it is reported here, once per row.
  if (proc && proc.busy === true && row.agent !== 'codex' && proc.statusAt
      && Date.now() - ms(proc.statusAt) > MISSING_TRANSCRIPT_GRACE_MS
      && !missingTranscript.has(row.id) && !(row.transcript_path && fs.existsSync(row.transcript_path))) {
    missingTranscript.add(row.id);
    console.error(`[desk-sessions] ${row.id} is mid-turn but its transcript is missing: ${row.transcript_path}`);
  }
  if (tail) {
    // Carry the old reply forward rather than blanking it: a transcript that momentarily reads as
    // empty (mid-write, or a rotated file) must not erase what the session already said.
    // The prompt goes with its reply: replaced only when the reply is, blank when it is not in the window.
    if (tail.lastReply) {
      patch.last_reply = tail.lastReply.slice(0, TEXT_MAX);
      patch.last_prompt = tail.lastPrompt ? tail.lastPrompt.slice(0, TEXT_MAX) : null;
      patch.reply_at = tail.replyAt || row.reply_at || null;
    }
    // What a session is CALLED, in order of authority:
    //   1. a name typed by hand (ctrl-R in the session picker, written to the transcript as a
    //      `custom-title` record) — an explicit act, so it outranks everything, dispatched or not;
    //   2. the label the router wrote at dispatch, which names the job that was asked for;
    //   3. Claude Code's own generated title, for a session nobody dispatched and nobody named.
    // Refreshed every tick rather than stamped once, because 1 and 3 both change as work goes on.
    const named = tail.customTitle || (row.origin === 'adopted' ? tail.title : null);
    if (named && named.slice(0, 60) !== row.label) patch.label = named.slice(0, 60);
    // Kept separately from `label` as well: a glanceable surface shows the repo unless the user named
    // the session by hand, and `label` cannot answer which of the three sources it came from.
    const chosen = tail.customTitle ? tail.customTitle.slice(0, 60) : null;
    if (chosen !== (row.custom_title ?? null)) patch.custom_title = chosen;
  }

  // Whether a turn is in flight, and the last turn boundary. The process's own record says both
  // directly; the transcript is only the fallback, and it can be wrong on a long turn whose prompt has
  // scrolled out of the window readTail reads. sessionWatch writes the boundary the moment one happens;
  // this catches one it missed, since fs.watch drops events.
  const busy = proc && proc.busy != null ? proc.busy : !!(tail && tail.working);
  patch.working = alive && busy;
  // What it still has running in the background once its turn is over — an agent or a shell it started.
  // Every surface draws it the way it draws a turn in flight, so a reply is not read as the end of the work.
  Object.assign(patch, alive ? await io.backgroundOf(proc, row.transcript_path) : { bg_agents: null, bg_shell: false, bg_shells: null });
  // The net under the watcher's relay, for a finished turn fs.watch dropped.
  if (alive && tail && !busy) relay(row.id, tail, io);
  // The same net for the reply's notification. A finished turn newer than the one this row records is
  // one the watcher never reported, and without this the phone would never hear of it. Newer than the
  // row itself too: a resumed session's new row starts with no reply recorded, and the last turn of
  // the history it inherited is not news.
  // Reported only once the patch below is written, as the watcher does: a surface told `done` fetches
  // the reply at once, and asked first it gets the previous one.
  const unreported = tail && tail.replyAt && ms(tail.replyAt) > Math.max(ms(row.reply_at), ms(row.started));
  // Written as-is, so a wrong value cannot stick (turnBoundary says which source is trusted when).
  const turnAt = turnBoundary(proc, tail, row.active_at);
  if (turnAt && ms(turnAt) !== ms(row.active_at)) patch.active_at = turnAt;

  // The transcript watcher mirrors as the session writes (mirrorAsWritten below), which is what makes a
  // session pickable up on another machine at any moment — including mid-turn while this one is
  // asleep or gone, which is exactly when it matters. This is the net under it for a write fs.watch
  // dropped, at the end of a turn.
  // A Codex rollout is not mirrored: Codex sessions are resumed only on the machine that ran them.
  if (tail && !busy && row.claude_session_id && row.agent !== 'codex' && tail.bytes > (row.mirror_offset || 0)) {
    try {
      const at = await io.mirrorUp(row.claude_session_id, row.transcript_path, row.mirror_offset || 0);
      if (at != null) { patch.mirror_offset = at; patch.mirror_at = new Date().toISOString(); }
      mirrorFailing.delete(row.id);
    } catch (e) {
      // A failed upload leaves mirror_offset where it was, so the next idle tick sends the same bytes
      // again and one network blip costs nothing. Only a mirror that stays broken is an error: a
      // console.error opens an incident, so it is raised once per failing streak, not per tick.
      const f = mirrorFailing.get(row.id) || { since: Date.now(), raised: false };
      mirrorFailing.set(row.id, f);
      if (!f.raised && Date.now() - f.since >= MIRROR_FAIL_RAISE_MS) {
        f.raised = true;
        console.error(`[desk-sessions] mirror failing for ${row.id} since ${new Date(f.since).toISOString()}:`, e.message);
      } else {
        console.warn('[desk-sessions] mirror (will retry):', e.message);
      }
    }
  }

  const closed = !alive && !starting && ageS > LAUNCH_GRACE_S;
  if (closed) {
    // The two closed states say whether anything can be done about it, and nothing else:
    //   evicted — the transcript is known, so `claude --resume` brings the whole conversation back
    //             in a new tab. Exactly what the Pi means by it; a closed tab is not special.
    //   ended   — no conversation was ever bound (claude never came up), so there is nothing to
    //             resume and offering it would be a lie.
    patch.status = row.claude_session_id ? 'evicted' : 'ended';
    patch.ended = new Date().toISOString();
    patch.working = false;
    row.status = patch.status;   // stop watching it on this tick, not the next
    // On the first tick after this process starts, a session that was mid-turn did not end: it died
    // with the Mac (a restart), in the middle of work. It is parked and then resumed with a note
    // saying so, rather than left parked. Fenced first: a session another machine took over is not.
    // Once per conversation: two rows can hold one conversation, and each resumed would start two copies.
    if ((startup || restartOwed.has(row.id)) && before.working === true && row.claude_session_id && !resumedAfterRestart.has(row.claude_session_id)) {
      resumedAfterRestart.add(row.claude_session_id);
      console.error(`[desk-sessions] ${row.id} was mid-turn when this machine went down; resuming it`);
      resumeAfter = true;
    } else {
      console.log(`[desk-sessions] ${row.id} ${patch.status} (its process has exited)`);
    }
    // A dispatched session's window is the session's alone; once it has exited nothing in it is
    // anyone's. A window opened by hand is left for the user.
    if (row.origin !== 'adopted') {
      io.closeHuskForTty(row.tty).catch((e) => console.error('[desk-sessions] close husk:', e.message));
    }
  }
  // The watcher pushes every real change the moment it happens; this tick is the net under it. So a
  // tick that found nothing new writes nothing: an unconditional PATCH per resident session every 30s
  // was ~19k writes/day that no reader could tell apart from silence.
  const changes = realChanges(before, patch);
  const seenStale = Date.now() - ms(before.last_seen) > LAST_SEEN_REFRESH_MS;
  if (closed) {
    // Only while the row is still this machine's: one moved since this tick read it reads `transferred`,
    // which must stand, or the next follow-up starts a second copy here.
    let won;
    try { won = await io.patchDeskSessionIf(row.id, 'resident', { ...changes, last_seen: patch.last_seen }); }
    catch (e) {
      // The next tick closes it again, and must still know it died with the machine.
      if (resumeAfter) { resumedAfterRestart.delete(row.claude_session_id); restartOwed.add(row.id); }
      throw e;
    }
    restartOwed.delete(row.id);
    if (!won?.length) return true;
    // From `before`: the patch has cleared these. A turn that is resumed is told its machine restarted.
    const lost = !resumeAfter && lostBackgroundReport('[desk-sessions] a session\'s process vanished', [before]);
    if (lost) console.error(lost);
  } else if (Object.keys(changes).length || seenStale) {
    await io.patchDeskSession(row.id, { ...changes, last_seen: patch.last_seen });
    // The reaper measures idleness from it, right after this.
    if (changes.active_at) row.active_at = changes.active_at;
  }
  if (unreported) io.reportTurnEnd(row.id, tail);
  if (resumeAfter) {
    await io.insertCommand('resume_session', { target: 'mac', session: row.id, prompt: RESTARTED_MARKER('mac') })
      .catch((e) => console.error(`[desk-sessions] resuming ${row.id} after the restart failed:`, e.message));
  }
  // The net under the watcher for a self-close whose turn end fs.watch dropped.
  let leaving = false;
  if (alive && !busy && row.close_after_turn) leaving = await closeAfterTurn(row.id, tail, io) || leaving;
  if (alive && !busy && row.move_after_turn) leaving = await moveAfterTurn(row.id, tail, io) || leaving;
  // And for work held until the turn ended (onTurnEnd).
  if (alive && !busy && !proc.waiting) leaving = runAfterTurn(row.id) || leaving;
  return leaving;
}

// Conversations the restart case has already resumed, so a second row holding one is only parked.
const resumedAfterRestart = new Set();
// Rows found dead mid-turn on the first tick whose close could not be written yet.
const restartOwed = new Set();

// Sessions being closed right now, so the watcher and the tick never both close one.
const closing = new Set();

/**
 * Close a session that asked to close itself (end_session on its own row stamps `close_after_turn`),
 * once the turn it asked in has ended and its reply is out. Asked mid-turn, closing at once would kill
 * the process before the reply is written. Re-reads the row: the flag is set mid-turn, after the tick
 * that the watcher's rows came from.
 */
async function closeAfterTurn(id, tail, io) {
  if (closing.has(id)) return true;
  closing.add(id);
  try {
    const row = await io.deskSession(id);
    if (!row || row.status !== 'resident' || !row.close_after_turn) return false;
    if (!tail?.replyAt || ms(tail.replyAt) <= ms(row.close_after_turn)) return false;
    // In another turn, stopped on a dialog in one, or with agents of its own still running (closing kills
    // them): the next turn end or tick closes it.
    const inTurn = () => {
      const rec = row.pid ? (row.agent === 'codex' ? io.codexSessionOf(row.pid) : io.sessionOf(row.pid)) : null;
      return !!(rec?.busy || rec?.agentsOnly || rec?.waiting);
    };
    if (inTurn()) return false;
    const patch = { status: row.claude_session_id ? 'evicted' : 'ended', ended: new Date().toISOString(),
                    working: false, close_after_turn: null };
    // The whole conversation goes up first, so it can be resumed on either machine.
    if (row.claude_session_id && row.transcript_path && row.agent !== 'codex') {
      try {
        const at = await io.mirrorUp(row.claude_session_id, row.transcript_path, row.mirror_offset || 0);
        if (at != null) { patch.mirror_offset = at; patch.mirror_at = new Date().toISOString(); }
      } catch (e) { console.error(`[desk-sessions] mirror before self-close of ${id}:`, e.message); }
    }
    if (inTurn()) return false;   // a message started one while the mirror went up
    if (row.tty) await io.closeTabForTty(row.tty);
    await io.patchDeskSessionIf(id, 'resident', patch);
    console.log(`[desk-sessions] closed ${id} after its reply, as it asked`);
    return true;
  } finally { closing.delete(id); }
}

/**
 * Move a session that asked to move itself (transfer_session on its own row stamps `move_after_turn`),
 * once the turn it asked in has ended. The move itself is the ordinary transfer, run through the queue
 * like any other, with `self` so the destination restarts its turn and says it moved itself. Re-reads
 * the row: the stamp is written mid-turn, after the tick the watcher's rows came from.
 */
const moving = new Set();
const moveSent = new Map();   // session id -> the stamp whose transfer is already queued
async function moveAfterTurn(id, tail, io) {
  if (moving.has(id)) return true;
  moving.add(id);
  try {
    const row = await io.deskSession(id);
    const rec = row?.pid ? io.sessionOf(row.pid) : null;
    const move = dueMove(row, tail, rec?.busy === true || !!rec?.agentsOnly || !!rec?.waiting);
    if (!move) return false;
    // Queued before the stamp is cleared: the stamp is the only record of the move, so one cleared first is
    // lost for good when the queueing fails.
    if (moveSent.get(id) !== move.at) {
      await io.insertCommand('transfer_session', { target: 'mac', session: id, to: move.to, self: true,
                                                   ...(move.show ? { show: true } : {}) });
      moveSent.set(id, move.at);
      console.log(`[desk-sessions] ${id} finished its turn; moving it to ${move.to}, as it asked`);
    }
    await io.patchDeskSession(id, { move_after_turn: null });
    moveSent.delete(id);
    return true;
  } catch (e) {
    console.error(`[desk-sessions] moving ${id} after its turn, as it asked, failed (the next tick tries again):`, e.message);
    return true;
  } finally { moving.delete(id); }
}

/**
 * Mark whichever session owns `tty` as read, if its reply is still unread.
 *
 * Called when Hammerspoon sees the Terminal tab change (session-read.lua), which is an EVENT — app
 * activation, window focus, tab title. The terminal's own unread bell cannot be asked for: Terminal.app
 * sets it from a BEL and clears it on selection, and its AppleScript dictionary has no property for it.
 * So what is reported is the thing that CLEARS the bell — the tab being frontmost — at the moment it
 * happens rather than on anyone's timer.
 *
 * Writes only when it would change something, so a tab switched to repeatedly costs one write.
 */
export async function markTtyRead(tty) {
  if (!tty) return false;
  let rows;
  try { rows = await deskSessionsFor('desk', 'resident'); }
  catch (e) { console.error('[desk-sessions] reading resident rows to mark %s read:', tty, e.message); return false; }
  const row = (rows || []).find((r) => r.tty === tty);
  if (!row || !row.reply_at) return false;
  if (row.seen_at && Date.parse(row.seen_at) >= Date.parse(row.reply_at)) return false;
  await patchDeskSession(row.id, { seen_at: new Date().toISOString() });
  console.log(`[desk-sessions] ${row.id} read on screen (${tty})`);
  return true;
}

export async function tick(io = real) {
  // Messages and pictures handed to a session by file. They are dictated speech and the user's photos — not
  // something to leave lying in a home directory for ever (the window is on sweepStashedPrompts).
  io.sweepStashedPrompts();

  // Retention lives on the Pi (`sweepRetention` in pi-desk), which is always on — one rule in one
  // file, covering every kind of row rather than only the adopted ones this machine happens to make.

  const launches = launchSnapshot();
  let rows;
  try { rows = await io.deskSessionsFor('desk', 'resident'); }
  catch (e) { return listStreak.fail(e); }
  listStreak.ok();
  // Codex sessions (`agent = 'codex'`) too, read from the rollout each holds open (codex.js). Only the
  // ones a row was written for: a `codex` opened by hand is not adopted.
  // A list that could not be read (null) says nothing about its rows, so they are left as they are until the
  // next tick: read as empty, it closed every running session, and messages to them were refused.
  const procs = await io.claudeProcesses();
  const codex = io.liveCodexSessions();
  const unlisted = (row) => (row.agent === 'codex' ? !codex : !procs);
  const live = [...(procs?.live || []).map((p) => ({ ...p, agent: 'claude' })), ...(codex || [])];
  const byPid = new Map(live.map((p) => [p.pid, p]));
  const claimed = new Set();
  // Conversations another machine holds resident, for fencing: one read per tick.
  let elsewhere;
  try { elsewhere = new Map((await io.residentElsewhere('desk')).map((r) => [r.claude_session_id, r])); }
  catch (e) { return listStreak.fail(e); }
  const { startup } = io.run;

  // Every running row finds its process first, so what is left over is exactly what nobody tracks.
  const residents = rows.filter((r) => r.status === 'resident');
  for (const row of residents) {
    if (unlisted(row)) continue;
    const proc = processOf(row, live.filter((p) => p.agent === (row.agent || 'claude')), byPid, claimed);
    if (proc) claimed.add(proc.pid);
    // Being handed over by this Mac itself: closing it, and what its row says, is that transfer's to do.
    if (handingOver.has(row.claude_session_id)) continue;
    const where = proc ? movedTo(row, elsewhere, proc.startedAt) : null;
    if (where) {
      try { await fence(row.id, proc.tty || row.tty, where, { row, file: proc.transcriptPath || row.transcript_path, startedAt: proc.startedAt }, io); } catch (e) { console.error(`[desk-sessions] fencing ${row.id}:`, e.message); }
      row.status = 'fenced';   // not watched, not reaped
      continue;
    }
    try {
      // A session another machine took over while this one was down is not resumed here on restart.
      const starting = !proc && (row.agent || 'claude') === 'claude' && comingUp(row, procs.starting);
      const leaving = await reconcile(row, proc, startup && !elsewhere.has(row.claude_session_id), starting, io);
      patchFailing.delete(row.id);
      if (row.status === 'resident' && proc && !leaving) {
        let bytes = 0;
        try { bytes = row.transcript_path ? fs.statSync(row.transcript_path).size : 0; }
        catch (e) { if (e.code !== 'ENOENT') console.warn(`[desk-sessions] stat of ${row.id}'s transcript:`, e.message); }
        try { await io.reapIdle(row, proc, bytes); }
        catch (e) { console.error(`[desk-sessions] idle reaper on ${row.id}:`, e.message); }
      }
    }
    catch (e) {
      const f = patchFailing.get(row.id) || { since: Date.now(), raised: false };
      patchFailing.set(row.id, f);
      if (!f.raised && Date.now() - f.since >= PATCH_FAIL_RAISE_MS) {
        f.raised = true;
        console.error(`[desk-sessions] patch failing for ${row.id} since ${new Date(f.since).toISOString()}:`, e.message);
      } else {
        console.warn('[desk-sessions] patch (will retry):', e.message.slice(0, 300));
      }
    }
  }
  if (mayAdopt(launches)) {
    for (const s of live) {
      if (claimed.has(s.pid) || s.agent === 'codex') continue;
      try { await adopt(s, elsewhere, io); }
      catch (e) { console.error('[desk-sessions] adopt:', e.message); }
    }
  }

  // Watch what is running. The tick's job here is only to NOTICE a session — everything the session
  // then does reaches the wall the instant it happens, without waiting for the next one.
  io.syncSessionWatch(residents, ...watchHooks(io));
  if (procs) io.run.startup = false;
}

/**
 * What the transcript watcher calls on this host (sessionWatch.js `syncSessionWatch`): the turn end, the
 * turn start, the post-turn close and move, and the mirror upload. One list, so a watch started at a
 * launch behaves exactly like one the tick starts.
 */
function watchHooks(io = real) {
  return [
    (id, tail) => {
      relay(id, tail, io);
      // Returned: the watcher sends `done` only once the row holds the reply.
      return io.patchDeskSession(id, {
        working: false,
        last_reply: tail.lastReply ? tail.lastReply.slice(0, TEXT_MAX) : null,
        last_prompt: tail.lastPrompt ? tail.lastPrompt.slice(0, TEXT_MAX) : null,
        reply_at: tail.replyAt || null,
        active_at: tail.turnAt || new Date().toISOString(),
        last_seen: new Date().toISOString(),
      }).catch((e) => console.error('[desk-sessions] turn-end patch:', e.message))
        // A turn that ended handing work to the background is told apart from one that finished by the
        // process's own record, which Claude Code rewrites a moment after the reply lands.
        .finally(() => { setTimeout(io.tickSoon, BACKGROUND_SETTLE_MS); runAfterTurn(id); });
    },
    (id, at) => {
      markTurnStart('[desk-sessions]', () => io.patchDeskSession(id, { working: true, active_at: at }), io.tickSoon);
    },
    (id, tail) => Promise.all([closeAfterTurn(id, tail, io), moveAfterTurn(id, tail, io)]),
    (id, tpath) => mirrorAsWritten(id, tpath, io)];
}

/**
 * Watch a session this host has just launched with a transcript it already has (a resume), from the
 * launch. Left to the next tick, the words it was resumed with are written before the watch attaches.
 * `seen` runs at the session's first turn start or turn end: proof it started, which the launch check
 * (applescript.js checkLaunch, through noteStarted) needs for a session that finishes its turn and
 * exits inside the check's window.
 */
export function watchLaunched(row, seen = () => {}) {
  return watchTranscript(row, ...tellFirstTurn(watchHooks(), seen), { launched: true });
}

/** The watcher's hooks, with `seen` run once, before the first turn start or turn end is handled. */
export function tellFirstTurn([onTurnEnd, onActivity, ...rest], seen) {
  let told = false;
  const once = () => { if (!told) { told = true; seen(); } };
  return [(id, tail) => { once(); return onTurnEnd(id, tail); },
          (id, at) => { once(); return onActivity(id, at); }, ...rest];
}

/**
 * Upload what a session has just written (the transcript watcher calls this a few seconds after a
 * write, sessionWatch.js `onAppend`). Re-reads the row so a session moved off this machine is not
 * uploaded over by the copy left here: only this machine's resident row mirrors.
 */
async function mirrorAsWritten(id, tpath, io) {
  const row = await io.deskSession(id);
  if (!row || row.status !== 'resident' || row.worker !== 'desk' || row.agent === 'codex') return;
  if (!row.claude_session_id || row.transcript_path !== tpath) return;
  const at = await io.mirrorUp(row.claude_session_id, tpath, row.mirror_offset || 0);
  if (at == null || at === row.mirror_offset) return;
  await io.patchDeskSession(id, { mirror_offset: at, mirror_at: new Date().toISOString() });
}

// One tick at a time. Parking a session takes seconds (`/exit`, then a wait), so a tick that parks
// several outlasts the interval — and a second tick started on rows read before the first wrote
// anything would act on stale state: it parked a session the first had just found typed into.
let ticking = false;
let again = false;
async function tickOnce() {
  if (ticking) return;
  ticking = true;
  try {
    do { again = false; await tick(); } while (again);
  } finally { ticking = false; }
}

/**
 * Run a tick now rather than at the next interval: a session just bound to its transcript is watched
 * from launch, not up to PRESENCE_MS later, which is longer than the hub waits for its first frame
 * (status-hub `unconfirmedThread`). A tick already running read its rows before the bind, so it is
 * followed by one more.
 */
export function tickSoon() {
  if (ticking) { again = true; return; }
  tickOnce().catch((e) => console.error('[desk-sessions] tick:', e.message));
}

export function startDeskSessions() {
  tickOnce();
  const timer = setInterval(tickOnce, config.PRESENCE_MS);
  return () => clearInterval(timer);
}
