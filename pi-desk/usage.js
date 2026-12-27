// What a running session holds, measured from /proc, for a machine whose sessions have no memory cgroup
// (Fly: its kernel mounts the memory controller as cgroup v1, which cgroups.js does not read).
import fs from 'node:fs';
import path from 'node:path';

/**
 * Megabytes held by `pid` and everything under it, or 0 when it is gone. Pss, not Rss: each session runs
 * the same node and python binaries, and Rss counts those shared pages once per process.
 */
export function treeMb(pid, proc = '/proc') {
  if (!pid) return 0;
  const kids = new Map();
  for (const d of fs.readdirSync(proc)) {
    if (!/^\d+$/.test(d)) continue;
    try {
      // The command name is in parentheses and may contain spaces; ppid is the 2nd field after it.
      const stat = fs.readFileSync(path.join(proc, d, 'stat'), 'utf8');
      const ppid = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
      kids.set(ppid, [...(kids.get(ppid) || []), Number(d)]);
    } catch { /* exited while listing */ }
  }
  let kb = 0;
  const seen = new Set(), todo = [Number(pid)];
  while (todo.length) {
    const p = todo.pop();
    if (seen.has(p)) continue;
    seen.add(p);
    try { kb += Number(fs.readFileSync(path.join(proc, String(p), 'smaps_rollup'), 'utf8').match(/^Pss:\s+(\d+)/m)?.[1] || 0); }
    catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ESRCH') console.warn(`[usage] reading the memory of ${p}: ${e.message}`); }
    todo.push(...(kids.get(p) || []));
  }
  return Math.round(kb / 1024);
}

/**
 * How much more the running sessions may take before each reaches `budgetMb`. `cgroupMb(name)` is the
 * session's cgroup reading, null where there is none; its process tree is measured then, because a session
 * read as empty has room reserved for memory it already holds.
 */
export function growthMb(residents, budgetMb, cgroupMb, tree = treeMb) {
  return residents.reduce((t, r) => t + Math.max(0, budgetMb - (cgroupMb(r.name) ?? tree(r.pid))), 0);
}
