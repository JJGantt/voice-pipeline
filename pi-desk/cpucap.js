// The processor cap on the Pi's sessions: one limit on s/ (cgroups.js), the parent of every session's
// cgroup, so all of them together, with everything they start, share it. The supervisor and every other
// service on the Pi are outside it. The kernel enforces it (cpu.max); nothing here watches usage.
//
// Pure apart from the file functions passed in, so it is testable off the Pi.
import path from 'node:path';

const PERIOD_US = 100000;
const MIN_PCT = 10;

/** The cap in percent of one core (400 is the whole Pi). A value that is not a usable number is reported and
 *  the default kept: written as it stands, the kernel would refuse it and leave every session uncapped. */
export function capPercent(raw, dflt, log = console) {
  if (raw === undefined || raw === '') return dflt;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= MIN_PCT) return n;
  log.error(`[cpucap] PI_DESK_SESSIONS_CPU_PCT is "${raw}", not a percentage of at least ${MIN_PCT} — using ${dflt}`);
  return dflt;
}

/** What cpu.max holds for a cap of `pct`. */
export const cpuMax = (pct) => `${Math.round(pct * PERIOD_US / 100)} ${PERIOD_US}`;

/** Put the cap on the sessions' parent cgroup. False, and an error, when it could not be. */
export function applyCap({ unit, sessions, pct, write, log = console }) {
  try {
    write(path.join(unit, 'cgroup.subtree_control'), '+cpu');
    write(path.join(sessions, 'cpu.max'), cpuMax(pct));
    return true;
  } catch (e) {
    log.error(`[cpucap] could not cap the sessions' processor use (${e.message}) — they run uncapped`);
    return false;
  }
}

/**
 * Why the process `pid` is NOT under the cap, or null when it is. Read from where the kernel says the
 * process is, never from what the launch meant to do: launch.sh's move into its cgroup can fail.
 */
export function uncapped({ pid, sessions, pct, read }) {
  let cg;
  try { cg = read(`/proc/${pid}/cgroup`).match(/^0::(.*)$/m)?.[1]; }
  catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ESRCH') return null;   // it has exited: nothing is running uncapped
    return `its cgroup cannot be read: ${e.message}`;
  }
  if (!cg) return 'it has no cgroup';
  if (!path.join('/sys/fs/cgroup', cg).startsWith(`${sessions}/`)) return `it is in ${cg}, outside the capped group`;
  let max;
  try { max = read(path.join(sessions, 'cpu.max')).trim(); }
  catch (e) { return `the cap cannot be read: ${e.message}`; }
  return max === cpuMax(pct) ? null : `the cap reads "${max}", not "${cpuMax(pct)}"`;
}
