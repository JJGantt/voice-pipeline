// Closing a session's process and knowing it is gone. A caller marks the session closed, or resumes its
// conversation elsewhere, on the strength of this: with the process still alive that is two writers on one
// transcript, so a process that will not go is an error, never a close.
import { execFile } from 'node:child_process';
import { pidAlive } from './discover.js';

/** Resolves once `pid` has exited, or after `ms`: true when it is gone. `caffeinate -w` (macOS) returns on
 *  the exit itself. Where it cannot run, the whole of `ms` is waited and the process looked at then. */
export async function exited(pid, ms, { alive = pidAlive, watch = watchExit } = {}) {
  if (!alive(pid)) return true;
  await watch(pid, ms);
  return !alive(pid);
}

function watchExit(pid, ms) {
  return new Promise((resolve) => {
    const from = Date.now();
    execFile('caffeinate', ['-w', String(pid)], { timeout: ms }, (e) => {
      if (e && !e.killed && e.signal == null) setTimeout(resolve, Math.max(0, ms - (Date.now() - from)));
      else resolve();
    });
  });
}

/** End `pid`: `ask` (typing /exit, which flushes the transcript), then SIGTERM, then `last` (taking its
 *  terminal away). Throws when it outlives all three. */
export async function closeProcess(pid, { ask, last = null, gone = exited, kill = (p) => process.kill(p, 'SIGTERM'),
                                          askMs = 5000, termMs = 5000, lastMs = 3000 }) {
  await ask();
  if (await gone(pid, askMs)) return;
  try { kill(pid); } catch (e) { if (e.code !== 'ESRCH') throw e; }
  if (await gone(pid, termMs)) return;
  if (last) {
    await last();
    if (await gone(pid, lastMs)) return;
  }
  throw new Error(`process ${pid} is still running after /exit and SIGTERM`);
}
