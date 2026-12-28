// Where work goes when the machine it reached cannot run it now. Shared by both desk consumers
// (pi-desk on the Pi and on Fly, and this orchestrator on the Mac), because the three machines are
// fallbacks for each other and have to agree on the order.
//
// THE RULE: work never queues, holds, waits, expires or is dead-lettered on one machine while another
// could run it. Fly can always run it: `GET /wake` on its desk app starts the machine (Fly's proxy holds
// the request until the server is listening, so a 200 means it is up). So the order is
//
//   from the Pi:  the Mac if it is awake and signed in, else Fly
//   from the Mac: the Pi if it is beating and signed in, else Fly
//   on Fly:       nowhere further — Fly launches anyway, and a shortage there is reported as an error
//
// A dead letter is only for when no machine could take the work (Fly itself would not wake), and is
// always a console.error.
//
// A handoff is a NEW desk_commands row with `payload.target` set, never a re-targeted one: each
// consumer wakes on inserts. The command that was handed on answers `handed to <machine> as <id> — <why>`
// (handedVerdict), which data-layer followHandoff parses to follow the work to where it really ran.

export const FLY_WAKE_URL = process.env.FLY_WAKE_URL || 'https://jared-desk-fly.fly.dev/wake';
// Fly's proxy answers once the machine has booted and the server is listening, which a cold start
// takes tens of seconds to do.
const FLY_WAKE_TIMEOUT_MS = Number(process.env.FLY_WAKE_TIMEOUT_MS || 120000);

/** The desk worker each machine's consumer beats and claims as. */
export const DESK_WORKER = { pi: 'pi-desk', mac: 'desk', fly: 'fly-desk' };
export const MACHINE_OF_WORKER = { 'pi-desk': 'pi', desk: 'mac', 'fly-desk': 'fly', 'rented-desk': 'rented' };
const NAME = { mac: 'the Mac', pi: 'the Pi', fly: 'Fly' };

/** Start the Fly desk machine and resolve once it answers. Throws when it does not. */
export async function wakeFly({ url = FLY_WAKE_URL, timeoutMs = FLY_WAKE_TIMEOUT_MS } = {}) {
  const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!r.ok) throw new Error(`Fly did not wake: ${url} answered ${r.status}`);
}

/**
 * Can the machine whose `worker_presence` row this is start a session right now: beating within
 * `staleS`, and signed in (Claude's login unexpired, or Codex signed in for a Codex session). A beat
 * without `login_expires_at` (an older consumer) counts as signed in. The same rule as data-layer
 * machinesReady.
 */
export function presenceReady(row, { staleS = 90, agent = 'claude', now = Date.now() } = {}) {
  const seen = row?.last_seen ? Date.parse(row.last_seen) : 0;
  if (!seen || (now - seen) / 1000 > staleS) return false;
  if (agent === 'codex') return row.info?.codex === true;
  const exp = row.info?.login_expires_at;
  return exp === undefined || !!(exp && Date.parse(exp) > now);
}

/** The next machine to try from `from`, given whether the other home machine can take it now. */
export function nextMachine(from, { macReady = false, piReady = false } = {}) {
  if (from === 'pi') return macReady ? 'mac' : 'fly';
  if (from === 'mac') return piReady ? 'pi' : 'fly';
  return null;   // Fly is the last resort
}

/** The detail a handed-on command answers with. */
export function handedVerdict(target, id, why) {
  return `handed to ${NAME[target]} as ${id}${why ? ` — ${why}` : ''}`;
}

/**
 * A failure another machine could get past: this one lacks the project, the incident launcher, a Codex
 * login. The consumer hands the command on (nextMachine) rather than dead-lettering it.
 */
export class Reroute extends Error {}

/**
 * The Claude model a session was asked to run on (a command's `model`, a desk_sessions row's), or null
 * for the host's default (Opus: config.DESK_MODEL, pi-desk/launch.sh). It reaches `claude --model`, so
 * anything but the shapes the CLI takes is dropped rather than passed on; desk_sessions.model holds the
 * same shapes (data-layer 00351).
 */
export function sessionModel(v) {
  const m = String(v ?? '').trim();
  return /^(opus|sonnet|haiku|fable|claude-[a-z0-9.-]+)(\[1m\])?$/.test(m) ? m : null;
}

/** The background work a session's row says it was waiting on (desk_sessions bg_shells, bg_agents), by name;
 *  "a background command" when only that there was one is known; null when none. */
export function lostBackground(row) {
  const names = [row?.bg_shells, row?.bg_agents].flatMap((v) => (Array.isArray(v) ? v : [])).filter(Boolean);
  return names.length ? names.join('; ') : row?.bg_shell === true ? 'a background command' : null;
}

/** The error for sessions cut off from background work they were waiting on (`what` says how), or null when
 *  none was. Nothing wakes such a session. The names are below the first line, by which reports are counted. */
export function lostBackgroundReport(what, rows) {
  const lost = rows.map((r) => [r, lostBackground(r)]).filter(([, work]) => work);
  if (!lost.length) return null;
  return `${what} with background work running; its result will not reach the session\n`
    + lost.map(([r, work]) => `${r.label || 'unnamed'} (${r.id}): ${work}`).join('\n');
}

/**
 * The resume_mirrored payload that moves a session's conversation, from its desk_sessions row. Every
 * movable session (Claude, with a conversation bound) can be resumed this way on any machine, because
 * the conversation is in the mirror.
 */
export function mirroredPayload(row, { target, from, prompt = null, msg = null, moved = null, midTurn = false, attachments = null, evacuated = false } = {}) {
  const model = sessionModel(row.model);
  return {
    target, claude_session_id: row.claude_session_id, repo: row.repo, label: row.label || null,
    origin: row.origin || 'dispatched', from,
    ...(model ? { model } : {}),
    ...(prompt ? { prompt } : {}),
    // Names, not paths: the machine that resumes it fetches the pictures itself (handoff.js withAttachments).
    ...(Array.isArray(attachments) && attachments.length ? { attachments } : {}),
    ...(msg ? { msg } : {}),
    ...(moved ? { moved, mid_turn: !!midTurn } : {}),
    // The machine it left has stopped answering, so what that one claimed and never finished is the
    // destination's to deliver (undelivered.js).
    ...(evacuated ? { evacuated: true } : {}),
  };
}

/**
 * What an expired or abandoned command becomes when it is sent to Fly instead (contract §6), or null
 * when it is not a kind that moves. `row` is the desk_sessions row the command names, for the two kinds
 * that address a session: a resume or a follow-up for a session on a machine that is not there moves
 * the conversation from the mirror, with the words riding along.
 */
export function flyCommandFor(cmd, row, from) {
  const p = cmd.payload || {};
  if (cmd.kind === 'open_session' || cmd.kind === 'resume_mirrored') {
    return { kind: cmd.kind, payload: { ...p, target: 'fly' } };
  }
  if (cmd.kind === 'resume_session' || cmd.kind === 'follow_up') {
    if (!row?.claude_session_id || row.agent === 'codex') return null;
    return { kind: 'resume_mirrored',
             payload: mirroredPayload(row, { target: 'fly', from, prompt: p.prompt || null, attachments: p.attachments,
                                             msg: p.msg || (p.prompt || p.attachments?.length ? cmd.id : null) }) };
  }
  return null;
}

/** The note a session evacuated from a dead machine is resumed with, when it was mid-turn there. */
export const MOVED_DEAD_MARKER = (machine) => `[Your machine (${machine}) stopped responding mid-session and this conversation was `
  + 'moved here from its last upload. Check what state the work is in (files, commits, deploys) before '
  + 'continuing, then carry on with the task.]';
/** The note a session that was mid-turn when its own machine restarted is resumed with. */
export const RESTARTED_MARKER = (machine) => `[This machine (${machine}) restarted mid-turn and this conversation was `
  + 'resumed from its transcript. Check what state the work is in (files, commits, deploys) before '
  + 'continuing, then carry on with the task.]';

/** The evacuate command's answer. */
export function evacuateVerdict(machine, moved, stuck, kept = []) {
  return `evacuated ${moved.length} session(s) from ${machine}: ${moved.join(', ') || 'none'}`
    + `; could not move: ${stuck.join(', ') || 'none'}`
    + (kept.length ? `; kept, used at the Mac: ${kept.join(', ')}` : '');
}

/**
 * Whether an evacuation of `machine` leaves this conversation where it is. A Mac session Jared opened
 * by hand or typed into at the Mac is his work in front of him: it is never moved off the Mac, however
 * long the Mac is silent (a closed lid, a Wi-Fi drop). `usedHere` is the set of conversation ids with
 * any Mac row that is `adopted` or carries `touched_at`, so a session he moved back keeps the mark.
 */
export function staysOnMachine(machine, row, usedHere) {
  return machine === 'mac' && (row.origin === 'adopted' || !!row.touched_at || usedHere.has(row.claude_session_id));
}

/**
 * Where a session this machine still has a live process for has been moved, or null when it is still
 * this machine's (contract §5). A machine that was unreachable comes back to find its sessions resumed
 * elsewhere: the row says `transferred`, or another worker holds the conversation resident. Its local
 * copy must then be closed, never written back to resident: two processes on one conversation diverge.
 * `elsewhere` maps a conversation id to the resident row another worker holds for it.
 *
 * Only a process that STARTED BEFORE the move is fenced (`startedAt`, ms). One started after it is a
 * deliberate resume here — by hand at the keyboard, or a resume under the row's own name — and closing
 * it would throw away what was just asked for.
 */
export function movedTo(row, elsewhere = new Map(), startedAt = 0) {
  if (!row) return null;
  const before = (t) => !startedAt || !t || startedAt < Date.parse(t);
  const other = row.claude_session_id ? elsewhere.get(row.claude_session_id) : null;
  if (other && before(other.started)) return MACHINE_OF_WORKER[other.worker] || other.worker;
  if (row.status === 'transferred' && before(row.ended)) return 'another machine';
  return null;
}
