// The write that marks a session as working the moment its turn starts. Both hosts' reconcile pass (the
// Mac's tick, pi-desk's reconcile) writes `working` and `active_at` again from the process itself, so a
// failed write here is an occurrence (console.warn), and the pass is run early rather than waited for.
// A database that stays unreachable is raised by that pass's own streak.
export const TURN_START_RECHECK_MS = 3000;

export async function markTurnStart(label, write, recheck, { delay = TURN_START_RECHECK_MS } = {}) {
  try { await write(); }
  catch (e) {
    console.warn(`${label} turn-start patch (will retry): ${e.message}`);
    setTimeout(recheck, delay);
  }
}
