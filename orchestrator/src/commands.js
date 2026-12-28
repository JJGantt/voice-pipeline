// Desk command queue consumer.
//
// The hub (on Fly) can't reach this Mac, so it enqueues into `desk_commands` and this drains the
// queue: realtime fires on INSERT for an immediate launch, and a slow poll catches anything the
// subscription missed. Claiming is a compare-and-swap on status, so a duplicate event can't open
// the same terminal twice.
//
// Two guards, because this ends in "run a shell command on the desk":
//   - the target path must be a directory THIS process published (repos.js owns that list) — a bad
//     or stale queue row can't `cd` anywhere else on disk;
//   - commands older than COMMAND_TTL_S are not run late here: they go to Fly (sendToFly), so a Mac
//     that was asleep doesn't wake up and open every terminal that was queued in the meantime, and
//     the work is still done somewhere.
//
// A command this Mac cannot run but another machine could (a project it does not have, no Codex
// login, no incident launcher) is handed on — to the Pi when it can take it, else to Fly (route.js)
// — rather than dead-lettered.
//
// Launching also pre-accepts the workspace-trust prompt for the target (see trust.js), since a
// session stuck on that modal is indistinguishable from one that never started.
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { pullFailure, dropUpstreamDuplicates, syncCheckout } from './pullfail.js';
import { execFile } from 'node:child_process';
import { reportUnbound } from './unbound.js';
import { promisify } from 'node:util';
import { config } from './config.js';

const exec = promisify(execFile);
import { refuseUnsigned } from './desksign.js';
import { pendingCommands, claimCommand, finishCommand, upsertDeskSession, deskSession, deskSessionForCommand,
         patchDeskSession, deadLetterCommand, abandonedClaims, insertCommand, patchDeskSessionIf,
         deskSessionsFor, residentElsewhere, workerPresence, sb } from './supabase.js';
import { recoverUndelivered, confirmCarried } from './undelivered.js';
import { wakeFly, presenceReady, nextMachine, handedVerdict, Reroute, mirroredPayload, sessionModel,
         MOVED_DEAD_MARKER, evacuateVerdict, DESK_WORKER, lostBackgroundReport } from './route.js';
import { awaitSessionOn, sessionOf, awaitNotWaiting, rowProcessGone } from './discover.js';
import { awaitCodexOn, codexSessionOf, codexReady } from './codex.js';

/** The conversation a row's process is in, read the way its agent records it. */
const sessionFor = (row) => (!row?.pid ? null : row.agent === 'codex' ? codexSessionOf(row.pid) : sessionOf(row.pid));
import { beginLaunch, endLaunch, tickSoon, onTurnEnd, beginHandover, watchLaunched } from './deskSessions.js';
import { watchTable } from './realtime.js';
import { checkMissed } from './missed.js';
import { isKnownRepo } from './repos.js';

// What a moved session is told when it resumes here, and the label that restarts its turn.
import { movedNote, movedMarker } from './movednote.js';
import { ensureTrusted } from './trust.js';
import { openFreshTab, openCodexTab, sendToTty, closeTabForTty, noteStarted, interruptTty, screenOfTty,
         focusTty, closeShellWindow, programsOn } from './applescript.js';
import { stopTurn } from './interrupt.js';
import { tmuxNameForTty } from './tmux.js';
import { isIncident } from './incident.js';
import { withAttachments, transcriptSize, awaitSubmitted, noteLaunch, awaitLaunched, DELIVER_CONFIRM_MS } from './handoff.js';
import { expectPrompt } from './sessionWatch.js';
import { mirrorUp, mirrorDown, mirrorHas, mirrorOffsetAfterDown } from './mirror.js';
import { fingerprint, noteRemoteInput } from './idle.js';
import { streak } from './streak.js';
import { sendToFly as moveToFly } from './tofly.js';

// Everything outside this file's rules (the database, tmux and Terminal, the mirror, git), so the tests run
// the rules with none of it (test/commands.test.js, through `withIo`).
const real = {
  pendingCommands, claimCommand, finishCommand, upsertDeskSession, deskSession, deskSessionForCommand,
  patchDeskSession, deadLetterCommand, abandonedClaims, insertCommand, patchDeskSessionIf, deskSessionsFor,
  residentElsewhere, workerPresence, refuseUnsigned, wakeFly, recoverUndelivered, confirmCarried,
  sessionFor, rowProcessGone, awaitNotWaiting, awaitSessionOn, beginHandover, watchLaunched,
  isKnownRepo, ensureTrusted, openFreshTab, openCodexTab, sendToTty, closeTabForTty,
  interruptTty, screenOfTty, focusTty, tmuxNameForTty, awaitSubmitted, awaitLaunched,
  noteRemoteInput, mirrorUp, mirrorDown, mirrorHas, codexReady, syncCheckout,
  transcriptSize,
};
let io = real;
export function withIo(fakes) { io = { ...real, ...fakes }; return () => { io = real; }; }
export const _test = { run: (c) => run(c), execute: (c) => execute(c), drain: () => drain(), sweep: () => sweepAbandonedClaims(),
                       recordDone: (...a) => recordDone(...a) };

// Appended only when a dispatch ASKED for a write-up (`report` on the command payload, set by the
// voice tool when the user says so). Reports are opt-in because most dispatched work just needs
// doing, and a page about a one-line change is noise.
//
// It rides in the prompt rather than living in CLAUDE.md so it can be per-request at all: a file
// both machines share applies to every session, including the ones opened by hand at the
// keyboard, which have no business filing reports at the user.
const REPORT_DIRECTIVE =
  '[When you have finished this work, call the publish_report tool with an HTML write-up of what '
  + 'you did — that is how Jared reads the outcome on his phone. Then answer normally here as '
  + 'well: the report is an extra artifact, never a replacement for replying.]';

let timer = null;
let draining = false;
// A command that lands while a drain is running would not be in the rows that drain already read, and its
// realtime event would be dropped by the guard below; without this it waits for the backstop poll.
let drainAgain = false;

/**
 * Bring a checkout up to date before a session opens in it.
 *
 * Non-fatal by design: a checkout that cannot fast-forward still opens, and the warning rides along
 * in the prompt so the session knows rather than silently building on a stale base.
 */
async function pull(dir) {
  try {
    await io.syncCheckout(dir, exec);
    return null;
  } catch (e) {
    const msg = pullFailure(e);
    try {
      const dropped = await dropUpstreamDuplicates(dir, exec);
      if (dropped) {
        console.warn(`[commands] ${dir} held ${dropped} local commit(s) already upstream under other hashes (pushed from a side worktree); moved the branch to its upstream`);
        return null;
      }
    } catch (e2) {
      console.warn(`[commands] duplicate check failed in ${dir}: ${pullFailure(e2)}`);
    }
    console.warn(`[commands] pull failed in ${dir}: ${msg}`);
    return `NOTE: this checkout could not be fast-forwarded (${msg}). Check git status and reconcile with origin before making changes.`;
  }
}

/** Where a repo lives on this machine. Never taken from a payload — only ever built and checked. */
function repoDir(name) {
  if (!name || name === 'root') return os.homedir();
  const dir = path.join(os.homedir(), 'repos', name);
  if (!io.isKnownRepo(dir)) throw new Reroute(`not a known project on the Mac: ${name}`);
  return dir;
}

/**
 * Type `text` into a running session and confirm it was submitted.
 *
 * "Sent" is reported only once the session's transcript holds the prompt (handoff.js): typing itself
 * reports nothing, and text can sit in the composer unsent while everything looks like it worked. A
 * session blocked on a permission prompt is never typed into, since the keys would answer the dialog:
 * the words are held until the dialog is gone (answered, or timed out by Claude Code after two
 * minutes) and delivered then. Only a dialog still up after DIALOG_WAIT_MS fails the command. `expect` is what the transcript will hold when that differs from the text typed. `cmd`
 * is the id the watcher stamps on the prompt these words become (sessionWatch.js `expectPrompt`), so
 * the device that sent them can recognise its own message coming back by id rather than by text.
 */
// Claude Code times its own dialogs out at two minutes; this is only the bound past that.
const DIALOG_WAIT_MS = 5 * 60 * 1000;

async function deliver(row, text, { expect = null, cmd = null } = {}) {
  if (!row) throw new Error('no such session');
  if (!row.tty) throw new Error(`no terminal recorded for ${row.id}`);
  let s = io.sessionFor(row);
  // A row left resident after its process exited: its tty may already belong to another session, and
  // typing there hands these words to the wrong conversation. Park the row and resume its conversation
  // with the words instead (resume_session finds a copy already running, or starts one). An error: the
  // reconciler should have parked it.
  if (row.worker === 'desk' && io.rowProcessGone(row, s)) {
    console.error(`[commands] ${row.id} was resident but its process ${row.pid} is gone; resuming its conversation with the follow-up instead of typing into ${row.tty}`);
    await io.patchDeskSession(row.id, { status: 'evicted', ended: new Date().toISOString(), working: false });
    const detail = await run({ id: crypto.randomUUID(), kind: 'resume_session',
      payload: { session: row.id, prompt: text, ...(cmd ? { msg: cmd } : {}) } });
    return `${row.id}'s process was gone — ${detail}`;
  }
  if (s?.waiting) {
    console.log(`[commands] ${row.id} is on a ${s.waiting}; holding the follow-up until it clears`);
    try { s = await io.awaitNotWaiting(row.pid, DIALOG_WAIT_MS); }
    catch (e) { throw new Error(`${row.id} ${e.message} — not typing into it`); }
    if (!s) throw new Error(`${row.id} ended while a follow-up waited on its dialog`);
  }
  const tpath = s?.transcriptPath || row.transcript_path || null;
  // A session still starting drops what is typed into it.
  if (tpath && row.agent !== 'codex') await io.awaitLaunched(row.id, tpath);
  const from = tpath ? io.transcriptSize(tpath) : 0;
  if (cmd) expectPrompt(row.id, text, cmd);
  // Before sending, so the idle reaper never reads these words in the transcript as typed at the Mac.
  await io.noteRemoteInput(row, text).catch((e) => console.error('[commands] note remote input:', e.message));
  const line = await io.sendToTty(row.tty, text);
  if (!tpath) return `sent ${text.length} chars to ${row.tty} (unconfirmed: no transcript bound yet)`;
  if (!(await io.awaitSubmitted(tpath, from, expect || line, DELIVER_CONFIRM_MS, { queued: !expect }))) {
    throw new Error(`typed into ${row.tty} but it never reached the transcript — likely sitting unsent in the composer`);
  }
  return `sent ${text.length} chars to ${row.tty}`;
}

/**
 * The last of a session's transcript, uploaded as it is parked: `{ mirror_offset, mirror_at }` for its row,
 * or nothing. A parked row is what another machine resumes from when this one is asleep, and the
 * watcher's upload trails the last write by seconds. A failed upload is reported and does not stop the park.
 */
async function lastMirror(row) {
  if (!row.claude_session_id || !row.transcript_path || row.agent === 'codex') return {};
  try {
    const at = await io.mirrorUp(row.claude_session_id, row.transcript_path, row.mirror_offset || 0);
    return at == null ? {} : { mirror_offset: at, mirror_at: new Date().toISOString() };
  } catch (e) {
    console.error(`[commands] ${row.id} parked with the end of its transcript not mirrored: ${e.message}`);
    return {};
  }
}

/**
 * Move a running session onto the screen (`show`) or off it. A shown session runs straight in a
 * Terminal window and a hidden one headless in tmux, and a process cannot move between the two, so it
 * is closed and resumed on the other side with its whole conversation, `prompt` riding along. A restart
 * would cut a turn in flight short, so mid-turn the move is made when the turn ends.
 */
async function moveScreen(row, show, cmd, prompt = null) {
  const where = show ? 'onto the screen' : 'to the background';
  if (!row.claude_session_id) throw new Error(`${row.id} has no conversation to restart ${where}`);
  if (row.working) {
    onTurnEnd(row.id, () => run({ id: crypto.randomUUID(), kind: 'show_session', payload: { session: row.id, show } })
      .then((r) => console.log(`[commands] moved ${where} after its turn: ${r}`)));
    return `in the middle of a turn; it moves ${where} when the turn ends`;
  }
  await io.closeTabForTty(row.tty);
  const won = await io.patchDeskSessionIf(row.id, 'resident',
    { status: 'evicted', ended: new Date().toISOString(), working: false, ...(await lastMirror(row)) });
  if (!won.length) throw new Error(`${row.id} moved to another machine while it was being closed, so it is not resumed here`);
  const p = cmd.payload || {};
  return run({ ...cmd, kind: 'resume_session',
               payload: { session: row.id, show, ...(prompt ? { prompt, msg: p.msg || cmd.id } : {}) } });
}

/** Put a running session on the screen, delivering `prompt` to it. */
async function toScreen(row, prompt, cmd) {
  const p = cmd.payload || {};
  if (!(await io.tmuxNameForTty(row.tty))) {
    const shown = await io.focusTty(row.tty);
    return prompt ? `${shown} — ${await deliver(row, prompt, { cmd: p.msg || cmd.id })}` : shown;
  }
  // Mid-turn the words go in now and the move waits for the turn; otherwise they ride the restart.
  if (prompt && row.working) return `${await deliver(row, prompt, { cmd: p.msg || cmd.id })} — ${await moveScreen(row, true, cmd)}`;
  return moveScreen(row, true, cmd, prompt);
}

async function run(cmd) {
  // Type a follow-up into a session this machine already has open, addressed by its tab's tty.
  if (cmd.kind === 'follow_up') {
    const session = String((cmd.payload || {}).session || '').trim();
    const prompt = await withAttachments((cmd.payload || {}).prompt, cmd.payload);
    if (!prompt) throw new Error('no prompt to send');
    const row = await io.deskSession(session);
    // A session the reconciler has already found dead has no tab to type into. Fail here rather than
    // letting AppleScript hunt for a tty that a later tab may have been given.
    if (row && row.status !== 'resident') throw new Error(`${session} has ended`);
    // The hub passes the sender's own message id as `msg` when it has one; the command id otherwise.
    return deliver(row, prompt, { cmd: (cmd.payload || {}).msg || cmd.id });
  }

  // Stop the turn a session is running, as Esc at the keyboard does (interrupt.js): what was queued
  // behind it runs next, and with nothing queued it waits for the next message.
  if (cmd.kind === 'interrupt_session') {
    const id = String((cmd.payload || {}).session || '').trim();
    const row = await io.deskSession(id);
    if (!row) throw new Error(`no such session: ${id}`);
    if (row.status !== 'resident') throw new Error(`${id} is not running`);
    if (!row.tty) throw new Error(`no terminal recorded for ${id}`);
    if (row.agent === 'codex') throw new Error('stopping a turn works on Claude sessions only');
    const session = io.sessionFor(row);
    // A Terminal tab is interrupted with Ctrl-C plus the return `do script` appends; on a permission
    // dialog that return could answer it. tmux sends a bare Esc, which only dismisses the dialog.
    if (session?.waiting && !(await io.tmuxNameForTty(row.tty))) {
      throw new Error(`${id} is waiting on a ${session.waiting}; answer it at the Mac`);
    }
    return stopTurn(id, {
      session, state: () => io.sessionFor(row),
      press: () => io.interruptTty(row.tty),
      screen: () => io.screenOfTty(row.tty),
      clear: () => io.interruptTty(row.tty, { clear: true }),
    });
  }

  // Name the session itself. `/rename` is the command the user types, so this is the same act rather than
  // a parallel label: Claude Code renames itself, the tab title changes, and it writes the
  // `custom-title` record the reconcile tick reads straight back into the row.
  if (cmd.kind === 'rename_session') {
    const id = String((cmd.payload || {}).session || '').trim();
    const name = String((cmd.payload || {}).name || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 60);
    if (!name) throw new Error('no name to set');
    const row = await io.deskSession(id);
    if (!row) throw new Error(`no such session: ${id}`);
    if (row.status !== 'resident') throw new Error(`${id} is not running`);
    // Codex has no rename a session records, so a Codex session's name lives on its row (`custom_title`,
    // which the tick keeps, as it keeps a name typed with /rename).
    if (row.agent === 'codex') {
      await io.patchDeskSession(id, { label: name, custom_title: name });
      return `renamed ${id} to ${name}`;
    }
    // The receipt is the `custom-title` record carrying the name, not the command text.
    await deliver(row, `/rename ${name}`, { expect: name });
    return `renamed ${id} to ${name}`;
  }

  // Close a session here — parked, not destroyed, whenever there is a transcript to come back to.
  // Same meaning as the Pi's eviction: the tab goes, the conversation does not.
  if (cmd.kind === 'end_session') {
    const id = String((cmd.payload || {}).session || '').trim();
    const row = await io.deskSession(id);
    if (!row) throw new Error(`no such session: ${id}`);
    if (row.tty) await io.closeTabForTty(row.tty);
    const status = row.claude_session_id ? 'evicted' : 'ended';
    // Only the row as it was read: one that moved to another machine meanwhile is not parked here.
    const won = await io.patchDeskSessionIf(id, row.status,
      { status, ended: new Date().toISOString(), working: false, ...(await lastMirror(row)) });
    if (!won.length) return `${id} is closed here; its conversation moved to another machine meanwhile`;
    return `${status === 'evicted' ? 'parked' : 'closed'} ${id}`;
  }

  // Show a running session in a Terminal window, or put it back in the background (data-layer
  // `session_window`). A session on the screen runs straight in a Terminal window and one in the
  // background headless in tmux, so moving it between the two restarts it with its whole conversation
  // (`claude --resume`). A parked one asked to be shown is resumed, shown.
  if (cmd.kind === 'show_session') {
    const p = cmd.payload || {};
    const id = String(p.session || '').trim();
    const show = p.show !== false;
    const row = await io.deskSession(id);
    if (!row) throw new Error(`no such session: ${id}`);
    if (row.worker !== 'desk') throw new Error(`${id} is not on the Mac`);
    if (row.status !== 'resident') {
      if (!show) return `${id} is not running, so it is not on the screen`;
      return run({ ...cmd, kind: 'resume_session', payload: { ...p, show: true } });
    }
    if (!row.tty) throw new Error(`no terminal recorded for ${id}`);
    const headless = !!(await io.tmuxNameForTty(row.tty));
    if (show && !headless) return `${id}: ${await io.focusTty(row.tty)}`;
    if (!show && headless) return `${id} is already in the background`;
    if (!show && row.origin === 'adopted') throw new Error(`${id} was opened by hand in Terminal, so its window is his to close`);
    return `${id}: ${await moveScreen(row, show, cmd)}`;
  }

  // Close a Terminal window that holds only an idle shell, by its tty: the window a session working the
  // screen through Terminal opened (data-layer drive_screen), closed when it is done with it.
  if (cmd.kind === 'close_window') {
    const tty = String((cmd.payload || {}).tty || '').trim();
    const done = await closeShellWindow(tty);
    // A program still running there (a script the session started and handed him a step in) is left to
    // finish: the window is closed once every such program has exited, so it is not left on his screen.
    if (done.startsWith('left open')) closeWhenFree(tty, done);
    return done;
  }

  // Bring a parked session back, with its whole conversation. `claude --resume` replays
  // the transcript, which is why the id is recorded the moment a session is launched or adopted.
  if (cmd.kind === 'resume_session') {
    const p = cmd.payload || {};
    const id = String(p.session || '').trim();
    const row = await io.deskSession(id);
    if (!row) throw new Error(`no such session: ${id}`);
    // Already open: resuming it is just talking to it, the same as the Pi does. Refusing here threw
    // away every follow-up that named a running session.
    const prompt = await withAttachments((cmd.payload || {}).prompt, cmd.payload) || null;
    if (row.status === 'resident') {
      if (p.show) return `${id} was already running — ${await toScreen(row, prompt, cmd)}`;
      if (!prompt) return `${id} was already running`;
      return `${id} was already running — ${await deliver(row, prompt, { cmd: p.msg || cmd.id })}`;
    }
    if (!row.claude_session_id) throw new Error(`${id} has no transcript recorded — cannot resume`);
    // ONE PROCESS PER CONVERSATION. A conversation can have several parked rows (every resume makes a
    // new one), and two of them resumed seconds apart would start two processes writing one transcript.
    // So the check is on the conversation, not on the row named: a copy already running takes the words.
    const running = (await io.deskSessionsFor('desk', 'resident'))
      .find((r) => r.claude_session_id === row.claude_session_id);
    if (running) {
      if (p.show) return `${id}'s conversation is already running as ${running.id} — ${await toScreen(running, prompt, cmd)}`;
      if (!prompt) return `${id}'s conversation is already running as ${running.id}`;
      return `${id}'s conversation is already running as ${running.id} — `
        + await deliver(running, prompt, { cmd: p.msg || cmd.id });
    }
    const dir = repoDir(row.repo);
    io.ensureTrusted(dir);
    if (row.repo !== 'root') await pull(dir);
    const sessionId = `mac-${cmd.id.slice(0, 8)}`;
    // The sender's message id, stamped on the prompt these words become, as `deliver` does for a
    // running session — without it the sender's placeholder stays under the whole turn.
    if (prompt) expectPrompt(sessionId, prompt, (cmd.payload || {}).msg || cmd.id);
    if (row.agent === 'codex' && !io.codexReady()) throw new Reroute('Codex is not signed in on the Mac');
    if (row.agent === 'codex' && isIncident(row.label)) throw new Error('an incident session runs only as Claude');
    noteLaunch(sessionId, prompt, row.transcript_path);
    beginLaunch();   // until the row exists — see open_session below
    try {
      const raw = row.agent === 'codex'
        ? await io.openCodexTab(dir, row.repo, prompt, sessionId, row.claude_session_id, !!p.show)
        : await io.openFreshTab(dir, row.repo, prompt, sessionId, row.claude_session_id, null, row.label, !!p.show,
                             sessionModel(row.model));
      const [how, tty] = String(raw).split('\t');
      // A NEW row for the new tab, exactly as the Pi makes a new tmux session on resume. The old row
      // stays parked until retention drops it; it is where that stretch of the conversation happened.
      await io.upsertDeskSession({
        id: sessionId, worker: 'desk', repo: row.repo, status: 'resident', agent: row.agent || 'claude',
        model: sessionModel(row.model),
        origin: row.origin || 'dispatched', command_id: cmd.id, tty: tty || null,
        label: row.label || null, claude_session_id: row.claude_session_id,
        transcript_path: row.transcript_path, mirror_offset: row.mirror_offset || 0,
        remote_inputs: prompt ? [fingerprint(prompt)] : [],
        // A session the user used at the Mac stays the user's through a resume he asked to see (`show`):
        // the new row's transcript scan starts at its own start, so it would otherwise read as hosted-only
        // and be parked again. Resumed in the background (a follow-up or a handoff's result arriving for
        // it), it is hosted again until he types into it, and parks when idle like any other.
        touched_at: p.show ? row.touched_at || null : null,
        active_at: new Date().toISOString(),
      });
      // Watched from the launch, not from the next tick, as the Pi does (pi-desk startSession). Only once
      // the row exists: the hub maps a row to its conversation on the row's first frame. What the session
      // wrote before this (its prompt, usually) is read as the turn's prefix, with the sender's id.
      io.watchLaunched({ id: sessionId, transcript_path: row.transcript_path }, () => noteStarted(tty));
      return `resumed ${id} here (${how})`;
    } finally { endLaunch(); }
  }

  // SOURCE half of a handover: this machine owns the session and is giving it up.
  //
  // Order matters and is the whole point. Close first, because resuming a transcript that is still
  // live elsewhere does not reattach — it starts a second process replaying the same file, and the
  // two diverge with one id between them. Then flush the mirror, which is only complete once the
  // session has stopped writing. Only then is the destination asked to pick it up.
  if (cmd.kind === 'transfer_session') {
    const id = String((cmd.payload || {}).session || '').trim();
    const to = ['pi', 'fly'].includes((cmd.payload || {}).to) ? cmd.payload.to : 'mac';
    const row = await io.deskSession(id);
    if (!row) throw new Error(`no such session: ${id}`);
    if (!row.claude_session_id) throw new Error(`${id} has no transcript recorded — nothing to hand over`);
    if (row.agent === 'codex') throw new Error(`${id} is a Codex session, and Codex sessions do not move between machines`);
    // Woken before the tab is closed: a Fly that will not answer leaves the session running here.
    if (to === 'fly') await io.wakeFly();
    // Marking the row transferred is the claim, conditional on it still being resident: a second
    // transfer of the same row (or one racing an evacuation) finds it already moved and stops here,
    // instead of asking the destination for a second copy of a conversation that is already going.
    // Read before the close: a session moved while working is told so and restarts its turn there.
    const midTurn = !(cmd.payload || {}).self && io.sessionFor(row)?.busy === true;
    const endHandover = io.beginHandover(row.claude_session_id);
    let won;
    try {
      won = await io.patchDeskSessionIf(id, 'resident',
        { status: 'transferred', ended: new Date().toISOString(), working: false });
    } catch (e) { endHandover(); throw e; }
    if (!won.length) { endHandover(); throw new Error(`${id} is not resident here (${row.status}), so it is not handed over again`); }
    try {
      if (row.tty) await io.closeTabForTty(row.tty);   // returns once claude has exited, its last records written
      const at = await io.mirrorUp(row.claude_session_id, row.transcript_path, row.mirror_offset || 0);
      const now = new Date().toISOString();
      if (at != null) await io.patchDeskSession(id, { mirror_offset: at, mirror_at: now });
      await io.insertCommand('resume_mirrored', {
        target: to, claude_session_id: row.claude_session_id, repo: row.repo,
        label: row.label, origin: row.origin || 'dispatched', from: 'mac',
        ...(sessionModel(row.model) ? { model: sessionModel(row.model) } : {}),
        ...((cmd.payload || {}).show ? { show: true } : {}),
        // A session that moved ITSELF is sent here only after its turn ended (move_after_turn), so
        // nothing was cut off; its next turn starts there, with the note saying it moved itself.
        ...((cmd.payload || {}).self ? { prompt: movedMarker('mac'), moved: 'it moved itself there with transfer_session', self: true }
          : midTurn ? { prompt: movedMarker('mac'), moved: `it was transferred to ${{ pi: 'the Pi', fly: 'Fly', mac: 'the Mac' }[to]} while working`, mid_turn: true }
          : {}),
      });
    } catch (e) {
      // Nothing was asked to pick it up, so it is left parked and resumable rather than marked as moved.
      await io.patchDeskSessionIf(id, 'transferred', { status: 'evicted' })
        .catch((e2) => console.error(`[commands] parking ${id} after a failed transfer:`, e2.message));
      throw e;
    } finally { endHandover(); }
    const lost = !(cmd.payload || {}).self && !midTurn && lostBackgroundReport(`[commands] a session was transferred`, [row]);
    if (lost) console.error(lost);
    return `handed ${id} to ${{ pi: 'the Pi', fly: 'Fly', mac: 'the Mac' }[to]}`;
  }

  // DESTINATION half: assemble the mirrored transcript here and resume it.
  if (cmd.kind === 'resume_mirrored') {
    const claudeId = String((cmd.payload || {}).claude_session_id || '').trim();
    const repo = String((cmd.payload || {}).repo || 'root').trim();
    if (!claudeId) throw new Error('no session id to resume');
    // One process per conversation, as in resume_session: a copy running here takes the words. A row left
    // resident by a process that is gone is parked, and the mirror, which is newer, is resumed.
    const here = (await io.deskSessionsFor('desk', 'resident')).find((r) => r.claude_session_id === claudeId);
    if (here && !io.rowProcessGone(here, io.sessionFor(here))) {
      const words = await withAttachments((cmd.payload || {}).prompt, cmd.payload) || null;
      const said = words ? ` — ${await deliver(here, words, { cmd: (cmd.payload || {}).msg || cmd.id })}` : '';
      return `${claudeId.slice(0, 8)} is already running here as ${here.id}${said}`;
    }
    if (here) await io.patchDeskSessionIf(here.id, 'resident', { status: 'evicted', ended: new Date().toISOString(), working: false });
    const dir = repoDir(repo);
    const { moved, mid_turn: midTurn, self, from } = cmd.payload || {};
    // A session the Pi moved mid-turn was closed with C-c, which Claude Code records as the user rejecting
    // the step it was on; mirrorDown rewrites those records so the session carries on here.
    const file = await io.mirrorDown(claudeId, dir, { movedMidTurn: !!(moved && midTurn), from, to: 'mac' });
    // Nothing mirrored means the session never sat idle long enough to be uploaded. Resuming would
    // open an empty conversation wearing its id, which is worse than not resuming at all.
    if (!file) throw new Error(`nothing has been mirrored for ${claudeId}`);
    io.ensureTrusted(dir);
    if (repo !== 'root') await pull(dir);
    const sessionId = `mac-${cmd.id.slice(0, 8)}`;
    // A follow-up rides along when the session's machine was asleep and the sender moved the session
    // here to deliver it (data-layer deliverFollowUp, the hub's session followup).
    // With it goes anything the machine it left had accepted that the mirror does not hold (undelivered.js).
    const { prompt, msg, carried } = await io.recoverUndelivered({ sb, cmd, file, here: 'the Mac', label: 'commands',
      prompt: await withAttachments((cmd.payload || {}).prompt, cmd.payload) || null });
    const size = io.transcriptSize(file);
    if (prompt && (carried.length || !moved)) expectPrompt(sessionId, prompt, msg);
    noteLaunch(sessionId, prompt, file);
    beginLaunch();   // until the row exists — see open_session below
    const taken = [];
    let opened = false;
    try {
      // The conversation is this machine's from here: a copy its sender left resident elsewhere is marked
      // moved, so that machine closes its process when it answers. Never a refusal: a machine that died
      // leaves its rows resident, and moving those is what this command is for.
      for (const r of (await io.residentElsewhere('desk')).filter((x) => x.claude_session_id === claudeId)) {
        if ((await io.patchDeskSessionIf(r.id, 'resident', { status: 'transferred', ended: new Date().toISOString(), working: false })).length) {
          taken.push(r.id);
          console.warn(`[commands] a conversation resumed here was still resident on another machine\n${r.id} (${r.worker}), command ${cmd.id}`);
        }
      }
      // A prompt rides along when the Pi hands over a resume it had no room for (pi-desk handResumeToMac),
      // and `moved` when it closed a session mid-turn for doing heavy work there (pi-desk onHeavy).
      const note = moved
        ? movedNote({ why: moved, from, to: 'mac', how: self ? 'self' : midTurn ? 'mid_turn' : 'between_turns' }) : null;
      const model = sessionModel((cmd.payload || {}).model);
      const raw = await io.openFreshTab(dir, repo, prompt, sessionId, claudeId, note,
                                     (cmd.payload || {}).label || null, (cmd.payload || {}).show === true, model);
      opened = true;
      const [how, tty] = String(raw).split('\t');
      await io.upsertDeskSession({
        id: sessionId, worker: 'desk', repo, status: 'resident', model,
        origin: (cmd.payload || {}).origin || 'dispatched', command_id: cmd.id, tty: tty || null,
        label: (cmd.payload || {}).label || null,
        claude_session_id: claudeId, transcript_path: file,
        mirror_offset: mirrorOffsetAfterDown(claudeId, file),
        remote_inputs: prompt ? [fingerprint(prompt)] : [],
        active_at: new Date().toISOString(),
      });
      io.watchLaunched({ id: sessionId, transcript_path: file }, () => noteStarted(tty));   // as resume_session above
      io.confirmCarried({ sb, carried, session: sessionId, file, size, source: from, label: 'commands' })
        .catch((e) => console.error('[commands] confirming recovered messages:', e.message));
      return `resumed ${claudeId.slice(0, 8)} here (${how})`;
    } catch (e) {
      // Nothing runs here, so the copies are given back rather than left marked as moved.
      if (!opened) for (const id of taken) {
        await io.patchDeskSessionIf(id, 'transferred', { status: 'resident', ended: null })
          .catch((e2) => console.error(`[commands] restoring ${id} after a failed resume:`, e2.message));
      }
      throw e;
    } finally { endLaunch(); }
  }

  // A machine stopped answering (the ops responder's /live, health/responder): every session it held
  // that can move is taken over HERE, from its last upload. Marking each row transferred is the claim —
  // conditional on it still being resident, so two machines evacuating at once never both resume one,
  // and the machine itself, if it comes back, closes its copy (deskSessions.js / pi-desk fencing).
  if (cmd.kind === 'evacuate') {
    const machine = String((cmd.payload || {}).machine || '');
    const worker = DESK_WORKER[machine];
    if (!worker) throw new Error(`unknown machine to evacuate: ${JSON.stringify(machine)}`);
    if (worker === 'desk') return `${machine} is this machine, and it is up — nothing moved`;
    const moved = [], stuck = [], cutOff = [];
    for (const row of await io.deskSessionsFor(worker, 'resident')) {
      if (row.agent === 'codex' || !row.claude_session_id) {
        stuck.push(`${row.id} (${row.agent === 'codex' ? 'a Codex session' : 'no conversation'})`);
        continue;
      }
      if (!(await io.mirrorHas(row.claude_session_id))) { stuck.push(`${row.id} (nothing mirrored)`); continue; }
      const won = await io.patchDeskSessionIf(row.id, 'resident',
        { status: 'transferred', ended: new Date().toISOString(), working: false });
      if (!won.length) continue;   // it moved or ended while this ran
      if (!row.working) cutOff.push(row);   // one mid-turn is told its machine stopped
      try {
        const take = { id: crypto.randomUUID(), kind: 'resume_mirrored',
                       payload: mirroredPayload(row, { target: 'mac', from: machine, evacuated: true,
                                                       prompt: row.working ? MOVED_DEAD_MARKER(machine) : null }) };
        // One this Mac cannot run (a project it does not have) goes on to the next machine.
        try { await run(take); } catch (e) { if (!(e instanceof Reroute)) throw e; await reroute(take, e.message); }
        moved.push(row.id);
      } catch (e) {
        // Not resumed here, so it is handed back to its row as it was rather than left marked as moved.
        await io.patchDeskSessionIf(row.id, 'transferred', { status: 'resident', ended: row.ended || null, working: row.working === true })
          .catch((e2) => console.error(`[commands] restoring ${row.id} after a failed evacuation:`, e2.message));
        stuck.push(`${row.id} (${e.message})`);
      }
    }
    if (stuck.length) console.error(`[commands] evacuating ${machine}: could not move ${stuck.join(', ')}`);
    const lost = lostBackgroundReport(`[commands] evacuating ${machine}: session(s) moved`, cutOff);
    if (lost) console.error(lost);
    return evacuateVerdict(machine, moved, stuck);
  }

  if (cmd.kind !== 'open_session') throw new Error(`unknown kind ${cmd.kind}`);
  const rawPath = String((cmd.payload || {}).path || '');
  const rawName = String((cmd.payload || {}).name || '').trim();
  if (!rawPath) throw new Error('no path in payload');

  // ROOT: a request that named no project, or one nothing matched. It opens in the home directory,
  // from which every repo is reachable, rather than being refused — a dispatched request that lands
  // somewhere useful beats one that does not land at all.
  //
  // It bypasses isKnownRepo deliberately, and safely: the home directory is not attacker-supplied,
  // it is this branch's own constant. The check exists so a crafted queue row cannot `cd` anywhere
  // on disk, and a fixed path chosen here cannot.
  const isRoot = rawName === 'root' || rawPath === '~';
  const target = isRoot ? os.homedir() : rawPath;
  if (!isRoot && !io.isKnownRepo(target)) throw new Reroute(`not a known project on the Mac: ${target}`);
  const name = isRoot ? 'root' : (rawName || null);
  // Otherwise the session opens straight onto "Do you trust the files in this folder?" and waits
  // for a click nobody is there to make — the launch looks like it worked and is actually stuck.
  const trust = io.ensureTrusted(target);
  // Pull before opening. Another machine, or a GitHub Action, has very likely pushed since this
  // checkout was last touched, and a session that starts on a stale tree writes against the wrong
  // base. Non-fatal: a checkout that cannot fast-forward (local changes, diverged) still opens, and
  // the warning rides along in the prompt so the session knows rather than silently building on it.
  const staleWarning = isRoot ? null : await pull(target);
  const spoken = await withAttachments((cmd.payload || {}).prompt, cmd.payload);
  const wantsReport = (cmd.payload || {}).report === true;
  const prompt = [staleWarning, spoken, (wantsReport && spoken) ? REPORT_DIRECTIVE : null].filter(Boolean).join('\n\n') || null;
  const startedAt = Date.now() - 1000;   // slack: ps reports a start time to the whole second
  const sessionId = `mac-${cmd.id.slice(0, 8)}`;
  const agent = (cmd.payload || {}).agent === 'codex' ? 'codex' : 'claude';
  if (agent === 'codex' && !io.codexReady()) throw new Reroute('Codex is not signed in on the Mac');
  if (agent === 'codex' && isIncident((cmd.payload || {}).label)) throw new Error('an incident session runs only as Claude');
  // The Claude model asked for, else the default (Opus); a Codex session has none.
  const model = agent === 'claude' ? sessionModel((cmd.payload || {}).model) : null;
  // Held from before the tab opens until its row exists. In between, the new claude looks exactly
  // like a session nobody dispatched, and adopting it would give one session two rows.
  noteLaunch(sessionId, prompt);
  beginLaunch();
  let how, tty;
  try {
    const raw = agent === 'codex'
      ? await io.openCodexTab(target, name, prompt, sessionId, null, (cmd.payload || {}).show === true)
      : await io.openFreshTab(target, name, prompt, sessionId, null, null, (cmd.payload || {}).label || null,
                           (cmd.payload || {}).show === true, model);
    // openFreshTab reports "<how>\t<tty>"; the tty is the handle a later follow-up addresses.
    [how, tty] = String(raw).split('\t');
    console.log(`[commands] opened session in ${target} (${how}${tty ? `, tty ${tty}` : ''}, trust: ${trust}`
      + `${prompt ? `, prompt: "${prompt.slice(0, 60)}"` : ''})`);

    // Publish it, as the most recently active session: it is the work the user just asked for.
    try {
      await io.upsertDeskSession({
        id: sessionId, worker: 'desk', repo: name || 'root', agent, model,
        status: 'resident', origin: 'dispatched', command_id: cmd.id, tty: tty || null,
        label: (cmd.payload || {}).label || null,
        prompt: prompt ? prompt.slice(0, 500) : null,
        remote_inputs: prompt ? [fingerprint(prompt)] : [],
        active_at: new Date().toISOString(),
      });
    } catch (e) { console.error('[commands] publish:', e.message); }
  } finally { endLaunch(); }

  // Which conversation it is, read from the process's own record once claude is up (discover.js).
  // Async on purpose: the launch has already happened and nothing should wait on it coming up. The
  // reconcile tick binds the same way, so a miss here costs one tick, not the session. A launch that
  // never started is reported by the launch's own check (applescript.js checkLaunch), so a miss here
  // is a plain line: reporting it too opened a second incident for the same failed launch.
  if (tty) {
    const bind = (s) => {
      console.log(`[commands] ${sessionId} -> ${agent} session ${s.claudeId}`);
      noteStarted(tty);
      return io.patchDeskSession(sessionId, { pid: s.pid, claude_session_id: s.claudeId, transcript_path: s.transcriptPath })
        .then(tickSoon);
    };
    const look = (opts) => (agent === 'codex' ? awaitCodexOn(tty, startedAt, opts) : io.awaitSessionOn(tty, startedAt, opts));
    look().then((s) => (s ? bind(s) : reportUnbound(agent, tty, sessionId, { look, bind, startedAt })))
      .catch((e) => console.error('[commands] session:', e.message));
  }

  return how;
}

const followUpChains = new Map();

// The words of a command that outlived its signature while its machine was off (desksign.js).
const keepStale = (cmd, why) => (cmd.kind === 'interrupt_session' ? null
  : io.deadLetterCommand(cmd, why).catch((e) => console.error('[commands] dead letter:', e.message)));


/** Insert a command for another machine, waking Fly first when it is for Fly. Returns its id. */
async function sendCommand(kind, payload) {
  if (payload.target === 'fly') await io.wakeFly();
  return io.insertCommand(kind, payload);
}

/** Where work this Mac cannot run goes: the Pi when it is beating and signed in, else Fly. */
async function elsewhere(agent = 'claude') {
  let pi = null;
  try { pi = await io.workerPresence(DESK_WORKER.pi); } catch (e) { console.warn('[commands] reading the Pi\'s presence:', e.message); }
  return nextMachine('mac', { piReady: presenceReady(pi, { agent }) });
}

/**
 * Resume one of this Mac's parked sessions on `target` from the mirror: flushed, marked transferred so
 * only one machine holds it, then asked for there. Fly is woken before anything is marked.
 */
async function handResume(row, target, { prompt = null, msg = null, attachments = null } = {}) {
  if (target === 'fly') await io.wakeFly();
  const at = row.transcript_path ? await io.mirrorUp(row.claude_session_id, row.transcript_path, row.mirror_offset || 0) : null;
  const now = new Date().toISOString();
  // Conditional on the row being as it was read: a second hand-over of the same conversation (an
  // evacuation, a transfer) that got there first already asked for its copy.
  const won = await io.patchDeskSessionIf(row.id, row.status, { status: 'transferred', ended: now, working: false,
                                   ...(at != null ? { mirror_offset: at, mirror_at: now } : {}) });
  if (!won.length) throw new Error(`${row.id} was already picked up elsewhere, so it is not handed over again`);
  try {
    return await io.insertCommand('resume_mirrored', mirroredPayload(row, { target, from: 'mac', prompt, msg, attachments }));
  } catch (e) {
    // Nothing was asked to pick it up, so it is left parked and resumable rather than marked as moved.
    await io.patchDeskSessionIf(row.id, 'transferred', { status: 'evicted' })
      .catch((e2) => console.error(`[commands] parking ${row.id} after a failed hand-over:`, e2.message));
    throw e;
  }
}

/** Hand a command this Mac cannot run (a Reroute) to the next machine. Returns the verdict. */
async function reroute(cmd, why) {
  const p = cmd.payload || {};
  console.log(`[commands] ${cmd.id} (${cmd.kind}) cannot run here: ${why} — handing it on`);
  if (cmd.kind === 'open_session') {
    const target = await elsewhere(p.agent === 'codex' ? 'codex' : 'claude');
    // The other machines launch by project name; the Mac's path means nothing there.
    const name = String(p.name || '').trim() || (p.path === '~' ? 'root' : path.basename(String(p.path || '')) || 'root');
    return handedVerdict(target, await sendCommand('open_session', { ...p, name, target }), why);
  }
  if (cmd.kind === 'resume_mirrored') {
    // Never back to a machine being evacuated: it still reads as ready for the 90 s after its last beat.
    const next = await elsewhere();
    const target = p.evacuated && next === p.from ? 'fly' : next;
    return handedVerdict(target, await sendCommand('resume_mirrored', { ...p, target }), why);
  }
  if (cmd.kind === 'resume_session') {
    const row = await io.deskSession(String(p.session || '').trim());
    if (!row?.claude_session_id || row.agent === 'codex') throw new Error(why);   // a Codex conversation cannot move
    const target = await elsewhere();
    return handedVerdict(target, await handResume(row, target, { prompt: p.prompt || null, attachments: p.attachments, msg: p.msg || cmd.id }), why);
  }
  throw new Error(why);
}

/**
 * A command this Mac claimed and cannot run in time — it expired before the Mac saw it (asleep), or the
 * Mac claimed it and stopped before finishing. It goes to Fly (tofly.js): a resume or a follow-up moves its
 * conversation there from the mirror, words included. Dead-lettered only when it cannot move or Fly will
 * not wake. Every case is a console.error: the work reached Fly this way because the machine it was meant
 * for did not take it.
 */
const sendToFly = (cmd, why, status) => moveToFly(cmd, why, status, {
  from: 'mac', worker: 'desk', tag: 'commands',
  readRow: io.deskSession, residents: residentCopies, patchIf: io.patchDeskSessionIf, presence: io.workerPresence,
  mirrorUp: (row) => io.mirrorUp(row.claude_session_id, row.transcript_path, row.mirror_offset || 0),
  wakeFly: io.wakeFly, insert: io.insertCommand, recordDone, finish: io.finishCommand, deadLetter: io.deadLetterCommand,
});

/** Every resident row of a conversation, on this Mac and elsewhere. */
async function residentCopies(claudeId) {
  return [...await io.deskSessionsFor('desk', 'resident'), ...await io.residentElsewhere('desk')]
    .filter((r) => r.claude_session_id === claudeId);
}

// Commands that ran here and whose 'done' could not be written: id -> detail. Their rows still read
// 'running', which the abandoned-claim sweep would otherwise take for work that never happened.
const ranUnrecorded = new Map();

/** Write a finished command's 'done', trying again on a failed write. A command that RAN is never
 *  ended as an error for want of this write: the sender reads an error as a refusal and starts the work
 *  a second time. */
async function recordDone(cmd, detail, { tries = 3, pauseMs = 1500 } = {}) {
  for (let i = 1; ; i += 1) {
    try { await io.finishCommand(cmd.id, 'done', detail); ranUnrecorded.delete(cmd.id); return true; }
    catch (e) {
      if (i >= tries) {
        ranUnrecorded.set(cmd.id, detail);
        console.error(`[commands] ${cmd.id} (${cmd.kind}) ran, but its result could not be written (${e.message}); the sweep writes it`);
        return false;
      }
      await new Promise((r) => setTimeout(r, pauseMs * i));
    }
  }
}

const inHand = new Set();   // ids of commands taken here and not ended yet

async function execute(cmd) {
  inHand.add(cmd.id);
  try { await carryOut(cmd); } finally { inHand.delete(cmd.id); }
}

async function carryOut(cmd) {
  let detail;
  try {
    try { detail = await run(cmd); }
    catch (e) { if (!(e instanceof Reroute)) throw e; detail = await reroute(cmd, e.message); }
  } catch (e) {
    console.error('[commands] failed:', e.message);
    await io.finishCommand(cmd.id, 'error', e.message).catch((err) => console.error('[commands] finish:', err.message));
    // A stop that failed is not work to keep for later: the moment it was for has passed.
    if (cmd.kind === 'interrupt_session') return;
    await io.deadLetterCommand(cmd, e.message).catch((err) => console.error('[commands] dead letter:', err.message));
    return;
  }
  await recordDone(cmd, detail);
}

/** A follow-up for a session open on this Mac: late or not, it can be delivered now. */
async function deliverableHere(cmd) {
  if (cmd.kind !== 'follow_up') return false;
  const target = (cmd.payload || {}).target;
  if (target && target !== 'mac') return false;
  const row = await io.deskSession(String((cmd.payload || {}).session || '').trim());
  return row?.worker === 'desk' && row.status === 'resident';
}

const drainStreak = streak('[commands] drain');
async function drain() {
  if (draining) { drainAgain = true; return; }
  draining = true;
  drainAgain = false;
  try {
    for (const cmd of await io.pendingCommands()) {
      if (await io.refuseUnsigned(cmd, { claim: io.claimCommand, finish: io.finishCommand, keep: keepStale })) continue;
      const ageS = (Date.now() - new Date(cmd.created).getTime()) / 1000;
      // Late: a laptop that was asleep must not wake up and open every terminal queued in the
      // meantime, and the work must still happen, so it goes to Fly. Not a command already for Fly,
      // which runs whatever reaches it; and not a follow-up for a session open here, which the Mac can
      // deliver now.
      const target0 = (cmd.payload || {}).target;
      // A stop is for the turn running when it was pressed; late, it would stop whatever runs now.
      if (cmd.kind === 'interrupt_session' && ageS > config.COMMAND_TTL_S && (!target0 || target0 === 'mac')) {
        if (await io.claimCommand(cmd.id)) {
          console.warn(`[commands] ${cmd.id} (interrupt_session) expired unrun after ${Math.round(ageS)}s — dropped`);
          await io.finishCommand(cmd.id, 'expired', `not run: ${Math.round(ageS)}s old`);
        }
        continue;
      }
      // Nor one for the rented Mac, whose own host refuses it late (rented-desk/host.js).
      let here = false;
      if (ageS > config.COMMAND_TTL_S && target0 !== 'fly' && target0 !== 'rented') {
        // Unreadable is not "no such session": the command stays pending and is looked at again shortly.
        try { here = await deliverableHere(cmd); }
        catch (e) {
          console.warn(`[commands] ${cmd.id} (${cmd.kind}) is late and its session could not be read (${e.message}); trying again`);
          setTimeout(drain, 5000);
          continue;
        }
      }
      if (ageS > config.COMMAND_TTL_S && target0 !== 'fly' && target0 !== 'rented' && !here) {
        if (await io.claimCommand(cmd.id)) {
          await sendToFly(cmd, `expired unrun — queued ${Math.round(ageS)}s before this machine saw it`, 'expired');
        }
        continue;
      }
      // Not ours: another machine is meant to run this. Without this check the Mac claims every
      // pending row the instant it appears — including ones the hub explicitly routed to the Pi —
      // and the Pi's consumer never sees them. Absent target means "whoever is here", which is the
      // Mac while it is awake.
      const target = (cmd.payload || {}).target;
      if (target && target !== 'mac') continue;
      if (!(await io.claimCommand(cmd.id))) continue;   // someone else took it
      // Not awaited and not chained behind the session's follow-ups: a stop that waited on a follow-up
      // held on a dialog would arrive after the moment it was for.
      if (cmd.kind === 'interrupt_session') {
        execute(cmd).catch((e) => console.error(`[commands] interrupt ${cmd.id}: ${e.message}`));
        continue;
      }
      if (cmd.kind === 'follow_up') {
        // Not awaited: a follow-up can be held for minutes on a dialog (deliver), and that must not
        // stop other commands. Chained per session, so two follow-ups to one session keep their order.
        const key = String((cmd.payload || {}).session || '');
        const prev = followUpChains.get(key) || Promise.resolve();
        inHand.add(cmd.id);   // from now, not from when its turn comes
        const next = prev.then(() => execute(cmd));
        followUpChains.set(key, next);
        next.finally(() => { if (followUpChains.get(key) === next) followUpChains.delete(key); });
        continue;
      }
      await execute(cmd);
    }
    drainStreak.ok();
  } catch (e) {
    drainStreak.fail(e);
  } finally {
    draining = false;
    if (drainAgain) drain().catch((e) => console.error(`[commands] drain re-run failed: ${e.message || e}`));
  }
}

/**
 * Commands this machine claimed and never finished.
 *
 * A crash, a restart, or a sleep between claim and finish leaves a row 'running' for ever: no
 * consumer will look at it again, and nothing anywhere says it did not happen. Only the claimer can
 * judge this — hence claimed_by — and only well after the longest legitimate launch could still be
 * in flight. What it finds goes to Fly (sendToFly) rather than being dropped.
 */
const CLAIM_STALE_S = parseInt(process.env.CLAIM_STALE_S || '900', 10);
const sweepStreak = streak('[commands] sweep claims');
async function sweepAbandonedClaims() {
  try {
    const cutoff = new Date(Date.now() - CLAIM_STALE_S * 1000).toISOString();
    for (const cmd of await io.abandonedClaims('desk', cutoff)) {
      // Still in hand here: a follow-up waiting its turn behind others held on a dialog ends by itself.
      if (inHand.has(cmd.id)) continue;
      // Ran is asked before the signature: read as too old to run, a command that ran would be answered as
      // refused and kept as work that never happened.
      // It ran: this process says so, or the session it started carries its id (a restart between the
      // launch and the write). Sent to Fly, the work would happen twice.
      const ran = ranUnrecorded.has(cmd.id) ? ranUnrecorded.get(cmd.id)
        : (await io.deskSessionForCommand(cmd.id)) ? 'ran; its result was not recorded at the time' : null;
      if (ran != null) { await recordDone(cmd, ran, { tries: 1 }); continue; }
      // Signed like any row this machine acts on: sending it to Fly signs it afresh with this Mac's key.
      if (await io.refuseUnsigned(cmd, { claim: async () => true, finish: io.finishCommand, keep: keepStale })) continue;
      await sendToFly(cmd, 'abandoned — claimed by desk and never finished', 'error');
    }
    sweepStreak.ok();
  } catch (e) { sweepStreak.fail(e); }
}

export function startCommands() {
  drain();
  sweepAbandonedClaims();
  const sweeper = setInterval(sweepAbandonedClaims, 300000);
  const rt = watchTable({
    channel: 'orch-commands', table: 'desk_commands', event: 'INSERT', onChange: drain, tag: 'commands',
  });
  // Backstop only: 5min while realtime is healthy, COMMAND_POLL_MS when it isn't. A launch that has
  // to wait for the backstop has usually already expired — the point is to reach a terminal state
  // so the hub UI stops spinning, not to run it late.
  const loop = () => {
    if (rt.isHealthy()) checkMissed(rt).catch((e) => console.warn(`[commands] missed-command check failed (will retry): ${e.message || e}`));
    drain();
    timer = setTimeout(loop, rt.isHealthy() ? 300000 : config.COMMAND_POLL_MS);
  };
  timer = setTimeout(loop, config.COMMAND_POLL_MS);
  return () => {
    if (timer) clearTimeout(timer);
    clearInterval(sweeper);
    rt.stop();
  };
}

/** The longest a closed-out Terminal window waits for its program to exit before it is left for good. */
const CLOSE_WAIT_MS = 2 * 60 * 60_000;

/** Close `tty`'s window once every program but its shell has exited. `caffeinate -w <pid>` returns when
 *  that process exits, so this waits on the exit itself rather than checking the tty on a timer. */
async function closeWhenFree(tty, why) {
  console.warn(`[commands] close_window ${why}; closing it when that exits`);
  try {
    const pids = await programsOn(tty);
    const exited = Promise.all(pids.map((pid) => exec('caffeinate', ['-w', String(pid)], { timeout: CLOSE_WAIT_MS }).catch(() => {})));
    await exited;
    const again = await closeShellWindow(tty);
    if (again.startsWith('left open')) console.warn(`[commands] close_window ${again} (after the first program exited); left open`);
    else console.log(`[commands] close_window on ${tty} after its program exited: ${again}`);
  } catch (e) {
    console.error(`[commands] close_window on ${tty} could not wait for its program: ${e.message || e}`);
  }
}
