// Files a session host leaves behind on its own disk, bounded.
import fs from 'node:fs';
import path from 'node:path';

/** Cut a log launchd appends to back to its last `keep` bytes once it is over `max`. launchd holds it open
 *  for appending, so it is shortened in place: a renamed one would go on being written under its new name. */
export function trimLog(file, max = 10 * 1024 * 1024, keep = 1024 * 1024) {
  try {
    const { size } = fs.statSync(file);
    if (size <= max) return false;
    const tail = Buffer.alloc(keep);
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, tail, 0, keep, size - keep); } finally { fs.closeSync(fd); }
    fs.truncateSync(file, 0);
    fs.appendFileSync(file, tail.subarray(tail.indexOf(10) + 1));
    return true;
  } catch (e) {
    if (e.code !== 'ENOENT') console.error(`[sweep] trimming ${file}:`, e.message);
    return false;
  }
}

/** Delete the files directly in `dir` whose name matches `re` and nothing has written for `maxAgeMs`. */
export function sweepOld(dir, re, maxAgeMs, now = Date.now()) {
  let names;
  try { names = fs.readdirSync(dir); }
  catch (e) { console.error(`[sweep] reading ${dir}:`, e.message); return 0; }
  let n = 0;
  for (const name of names.filter((x) => re.test(x))) {
    const f = path.join(dir, name);
    try { if (now - fs.statSync(f).mtimeMs > maxAgeMs) { fs.unlinkSync(f); n += 1; } }
    catch (e) { if (e.code !== 'ENOENT') console.error(`[sweep] ${f}:`, e.message); }
  }
  return n;
}
