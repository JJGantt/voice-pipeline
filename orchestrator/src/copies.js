// A mirrored resume makes the conversation this machine's. A copy its sender left resident on another machine
// is marked moved, so that machine closes its process when it answers. Never a refusal: a machine that died
// leaves its rows resident, and moving those is what the command is for. Shared by both session hosts.

/** Mark `rows` (resident elsewhere) moved, each only while it is still resident. Returns `giveBack()`, for a
 *  resume that then never launched: the copies read resident again rather than as moved to nowhere. */
export async function takeCopies(rows, { patchIf, tag, log = console }) {
  const taken = [];
  for (const r of rows) {
    const won = await patchIf(r.id, 'resident', { status: 'transferred', ended: new Date().toISOString(), working: false });
    if (!won?.length) continue;
    taken.push(r.id);
    log.warn(`[${tag}] a conversation resumed here was still resident on another machine\n${r.id} (${r.worker})`);
  }
  return async function giveBack() {
    for (const id of taken) {
      await patchIf(id, 'transferred', { status: 'resident', ended: null })
        .catch((e) => log.error(`[${tag}] restoring ${id} after a failed resume:`, e.message));
    }
  };
}
