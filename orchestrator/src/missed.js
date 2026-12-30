import { missedCommands } from './supabase.js';

// When this Mac last beat (repos.js), kept to tell a deaf channel from a sleeping Mac.
const beats = [];
const BEATS_KEPT = 500;   // about 4 h at one per 30 s; the backstop asks every 5 min
export function noteBeat(now = Date.now()) {
  beats.push(now);
  if (beats.length > BEATS_KEPT) beats.shift();
}

/** Whether this Mac was up while a command sent at `t` waited for it: it beat within the next 45 s (the
 *  beat is every 30 s). A dark wake beats once and sleeps again within seconds, so a command sent on the
 *  strength of that beat gets no beat after it, and says nothing about the channel. */
export const awakeAt = (t) => beats.some((b) => b >= t && b <= t + 45_000);

/**
 * A channel deaf while SUBSCRIBED (seen after a Supabase outage) delivers no INSERT, and the dispatcher
 * takes back a command the Mac has not claimed within its confirm window and sends it elsewhere, so no
 * pending row is ever left for the backstop drain to find: the work just goes to Fly. The backstop looks
 * for those take-backs instead. Any since the channel last subscribed is the error (a fallback won work
 * this Mac should have taken), and the channel is rebuilt. pi-desk runs the same check for the Pi.
 */
export async function checkMissed(rt, deps = { missedCommands, awakeAt }, { tag = 'commands', here = 'Mac' } = {}) {
  const since = rt.subscribedAt();
  if (!since) return false;
  const rows = (await deps.missedCommands(new Date(since).toISOString()))
    .filter((r) => deps.awakeAt(Date.parse(r.created)));
  if (!rows.length) return false;
  console.error(`[${tag}] ${rows.length} command(s) for this ${here} went unclaimed and were sent elsewhere while `
    + `realtime said SUBSCRIBED (${rows.map((r) => r.kind).join(', ')}); rejoining the channel`);
  rt.rejoin();
  return true;
}
