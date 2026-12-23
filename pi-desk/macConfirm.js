// A command sent to the Mac expects an answer: an awake Mac claims it (pending -> running) within
// seconds. Its presence row takes 90 s to go stale, so a Mac that has just frozen, crashed, or gone back to
// sleep after a dark wake (which lasts seconds, and beats) still looks awake when the command is sent.
// Pure over `sb` and `send`, so the rules are tested without Supabase.
import { handedVerdict } from '../orchestrator/src/route.js';

/** What a taken-back command's detail says, whichever dispatcher took it back (data-layer desk.ts, the
 *  hub's failover.js, this file). */
export const UNANSWERED = 'no answer from the Mac';

/**
 * Take back a command the Mac has not claimed and send it to Fly. Returns Fly's command id, or null when
 * the row was no longer pending (the Mac, or the dispatcher, has it).
 *
 * The dispatcher may be following this very command, so what the row says decides whether the work runs
 * twice: an `error` reads as a refusal and the dispatcher sends the work on itself, beside this copy. So
 * the row is claimed (`running`) while Fly is woken and ends as a handoff, which the dispatcher follows.
 * Left `running` by a crash here, it is this worker's abandoned claim and the sweep sends it to Fly.
 */
export async function takeBack({ id, kind, payload }, { sb, send, worker, seconds }) {
  const why = `${UNANSWERED} in ${seconds}s`;
  const patch = (filter, body, prefer) => sb(`desk_commands?id=eq.${id}${filter}`, {
    method: 'PATCH', headers: { Prefer: prefer },
    body: JSON.stringify({ ...body, updated: new Date().toISOString() }),
  });
  const won = await patch('&status=eq.pending',
    { status: 'running', claimed_by: worker, detail: `${why}; sending it to Fly` }, 'return=representation');
  if (!won?.length) return null;
  let to;
  try {
    // `path` is the Mac's own layout; Fly resolves the project by name.
    to = await send(kind, { ...payload, path: undefined, target: 'fly' });
  } catch (e) {
    await patch('', { status: 'error', detail: `${why}; sending it to Fly failed: ${e.message}` }, 'return=minimal');
    throw e;
  }
  await patch('', { status: 'done', detail: handedVerdict('fly', to, why) }, 'return=minimal');
  return to;
}

/** Whether the Mac has let a command go unanswered since its last beat: it is not there, however fresh
 *  that beat still looks. Its next beat clears this. */
export async function unansweredSince(lastSeen, sb) {
  const rows = await sb(`desk_commands?created=gt.${encodeURIComponent(lastSeen)}&payload->>target=eq.mac`
    + `&detail=like.${encodeURIComponent(`*${UNANSWERED}*`)}&select=id&limit=1`);
  return !!rows?.length;
}

/** The Mac beats every 30 s, so one that is up beats within this long of any moment (as awakeAt in
 *  orchestrator/src/missed.js). */
export const BEAT_WAIT_MS = 45_000;

/**
 * Report a command sent at `sentAt` and taken back, once a Mac that was up would have beaten again. No beat
 * since: it was asleep (a dark wake's one beat drew the command) and the fallback did its job, an
 * occurrence (console.warn). A beat since, or no way to tell: it was up and not claiming, an error.
 */
export async function reportUnanswered(what, sentAt, { sb, sleep, now = Date.now, log = console }) {
  await sleep(Math.max(0, sentAt + BEAT_WAIT_MS - now()));
  let seen;
  try {
    seen = Date.parse((await sb('worker_presence?worker=eq.desk&select=last_seen'))?.[0]?.last_seen);
  } catch (e) {
    log.error(`${what} (reading whether the Mac was up failed: ${e.message})`);
    return;
  }
  if (seen < sentAt) log.warn(`${what}; the Mac was asleep, no beat since it was sent`);
  else log.error(what);
}
