import { missedCommands } from './supabase.js';

/**
 * A channel deaf while SUBSCRIBED (seen after a Supabase outage) delivers no INSERT, and the dispatcher
 * takes back a command the Mac has not claimed within its confirm window and sends it elsewhere, so no
 * pending row is ever left for the backstop drain to find: the work just goes to Fly. The backstop looks
 * for those take-backs instead. Any since the channel last subscribed is the error (a fallback won work
 * this Mac should have taken), and the channel is rebuilt.
 */
export async function checkMissed(rt, deps = { missedCommands }) {
  const since = rt.subscribedAt();
  if (!since) return false;
  const rows = await deps.missedCommands(new Date(since).toISOString());
  if (!rows.length) return false;
  console.error(`[commands] ${rows.length} command(s) for this Mac went unclaimed and were sent elsewhere while `
    + `realtime said SUBSCRIBED (${rows.map((r) => r.kind).join(', ')}); rejoining the channel`);
  rt.rejoin();
  return true;
}
