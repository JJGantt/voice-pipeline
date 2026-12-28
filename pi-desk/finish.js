// How a command's end is written, and how the abandoned-claim sweep tells a command that ran from one
// that did not; and what a swept session row takes with it. Pure of the host: index.js passes its own `sb`.

/**
 * `finish(id, status, detail)` writes a command's end, trying again on a failed write, and never throws.
 * A 'done' that could not be written is remembered in `ranUnrecorded` (id -> detail): its row still reads
 * 'running', which the sweep would otherwise take for work that never happened and send to Fly to be
 * done a second time.
 */
export function makeFinish(sb, { log = console, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const ranUnrecorded = new Map();
  async function finish(id, status, detail, { tries = 3, pauseMs = 1500 } = {}) {
    for (let i = 1; ; i += 1) {
      try {
        await sb(`desk_commands?id=eq.${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers: { Prefer: 'return=minimal' },
          body: JSON.stringify({ status, detail: String(detail || '').slice(0, 500), updated: new Date().toISOString() }),
        });
        ranUnrecorded.delete(id);
        return;
      } catch (e) {
        if (i >= tries) {
          if (status === 'done') ranUnrecorded.set(id, detail);
          log.error(`[pi-desk] finish: ${id} ended ${status} and that could not be written (${e.message})`);
          return;
        }
        await sleep(pauseMs * i);
      }
    }
  }
  /** The detail to finish a claimed-and-unfinished command with when it in fact ran, else null: this
   *  process says so, or the session it started carries its id (a restart between launch and write). */
  async function ranAlready(cmd) {
    if (ranUnrecorded.has(cmd.id)) return ranUnrecorded.get(cmd.id) ?? '';
    const rows = await sb(`desk_sessions?command_id=eq.${encodeURIComponent(cmd.id)}&select=id&limit=1`);
    return rows?.length ? 'ran; its result was not recorded at the time' : null;
  }
  return { finish, ranAlready, ranUnrecorded };
}

/**
 * Forget swept session rows: each row is deleted, and its conversation's mirror with it only when no
 * other row names that conversation. A conversation leaves a closed row behind on every move and every
 * resume, so the row being forgotten is often not its last; cleared under a live one, the session keeps
 * appending from its offset and the next move resumes a conversation with its beginning missing.
 */
export async function forgetRows(rows, why, { sb, mirrorReset, log = console }) {
  for (const r of rows || []) {
    if (r.claude_session_id) {
      try {
        const others = await sb(`desk_sessions?claude_session_id=eq.${encodeURIComponent(r.claude_session_id)}`
                                + `&id=neq.${encodeURIComponent(r.id)}&select=id&limit=1`);
        if (!others?.length) await mirrorReset(r.claude_session_id);
      } catch (e) { log.error('[pi-desk] mirror reset:', e.message); continue; }
    }
    try {
      await sb(`desk_sessions?id=eq.${encodeURIComponent(r.id)}`, { method: 'DELETE', headers: { Prefer: 'return=minimal' } });
    } catch (e) { log.error('[pi-desk] forget:', e.message); continue; }
    log.log(`[pi-desk] forgot ${r.id} (${why})`);
  }
}

/** Work queued per key: each key's jobs run in order, and different keys do not wait for each other. */
export function perSession() {
  const tails = new Map();
  return (key, job) => {
    const next = (tails.get(key) || Promise.resolve()).then(job, job);
    tails.set(key, next);
    const drop = () => { if (tails.get(key) === next) tails.delete(key); };
    next.then(drop, drop);
    return next;
  };
}

/**
 * Settle the commands this machine claimed long ago and never finished (`rows`). One still in hand here
 * (`inHand(id)`: a follow-up waiting its turn behind others held on a dialog) is left to end by itself. One
 * that ran is finished as done, whatever its signature's age by now: read as too old to run, it would be
 * answered as refused and kept as work that never happened. The rest are sent on, if they are genuine.
 */
export async function settleClaims(rows, { inHand, ranAlready, refuse, finish, sendOn }) {
  for (const cmd of rows || []) {
    if (inHand(cmd.id)) continue;
    const ran = await ranAlready(cmd);
    if (ran != null) { await finish(cmd.id, 'done', ran, { tries: 1 }); continue; }
    // Signed like any row this machine acts on: sending it to Fly signs it afresh with this machine's key.
    if (await refuse(cmd)) continue;
    await sendOn(cmd);
  }
}
