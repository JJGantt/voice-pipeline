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
