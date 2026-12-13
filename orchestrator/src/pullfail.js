/**
 * The text of a failed `git pull`, for the report and the session's prompt.
 *
 * git puts the useful part on the lines AFTER the first: "Your local changes to the following files
 * would be overwritten by merge:" is followed by the files, and "Please commit your changes or stash
 * them" after that. Only the first line leaves the reader unable to tell which file blocked the pull
 * or which session left it, so the whole message goes, folded onto one line and capped.
 */
export function pullFailure(e, max = 500) {
  const raw = String((e && (e.stderr || e.message)) || e || '');
  const text = raw.split('\n').map(l => l.trim()).filter(Boolean).join(' ').replace(/\s+/g, ' ');
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * Fetch every remote and fast-forward the checked-out branch to its upstream.
 *
 * The fast-forward is `merge --ff-only @{u}`, not `pull --ff-only`: pull merges whatever FETCH_HEAD
 * lists, and FETCH_HEAD is one file shared by every process fetching in that checkout. Two fetches
 * interleaving (a session's own `git pull` while a dispatch pulls before opening) leave it with two
 * for-merge lines, and pull then dies with "Cannot fast-forward to multiple branches" on a checkout
 * that is perfectly up to date. The upstream ref is written atomically and never has that problem.
 */
export async function syncCheckout(dir, exec, timeout = 120000) {
  await exec('git', ['-C', dir, 'fetch', '--all', '--prune'], { timeout });
  await exec('git', ['-C', dir, 'merge', '--ff-only', '-q', '@{u}'], { timeout });
}

/**
 * Heal a checkout whose only local commits are already upstream under other hashes.
 *
 * A session that pushes by cherry-picking its commit into a side worktree leaves the original on
 * the checkout's branch, so the branch is "ahead N, behind N" with nothing of its own and
 * `pull --ff-only` refuses forever. When `git cherry` marks every local commit as already
 * upstream (`-`), moving the branch to its upstream loses nothing; `reset --keep` carries the
 * uncommitted changes other sessions have in the tree and refuses if one would be overwritten.
 * Returns the number of duplicate commits dropped, or 0 when it did nothing.
 */
export async function dropUpstreamDuplicates(dir, exec) {
  const { stdout } = await exec('git', ['-C', dir, 'cherry', '@{u}', 'HEAD']);
  const lines = String(stdout).split('\n').filter(Boolean);
  if (!lines.length || lines.some(l => !l.startsWith('- '))) return 0;
  await exec('git', ['-C', dir, 'reset', '-q', '--keep', '@{u}']);
  return lines.length;
}
