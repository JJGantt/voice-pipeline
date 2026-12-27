// Whose is a process found in the unit's cgroup when pi-desk starts (cgroups.js setupCgroups)? Pure, so it
// is testable off the Pi.

const descendsFrom = (pid, root, ppid) => {
  for (let p = pid, n = 0; p > 1 && n < 64; p = ppid.get(p), n++) if (p === root) return true;
  return false;
};

/**
 * `{ session }` naming the live session `pid` belongs to, `{ supervisor: true }` for this daemon and the tmux
 * server, or null for a leftover, which is killed.
 *
 * `sessions` are the live ones ({ name, pid }), `inSession` the session whose cgroup the process is in, if
 * any, and `ppid` maps each pid to its parent. The cgroup counts as well as descent: a command a session
 * detached (nohup, setsid, a shell that has exited) has init for a parent, and only its cgroup still says
 * whose it is.
 */
export function ownerOf({ pid, inSession = null, sessions, ppid, isSupervisor }) {
  const above = sessions.find((s) => descendsFrom(pid, s.pid, ppid));
  if (above) return { session: above.name };
  if (inSession && sessions.some((s) => s.name === inSession)) return { session: inSession };
  return isSupervisor ? { supervisor: true } : null;
}
