// Whether a tmux session with no agent in its pane is a husk to reap.
//
// tmux keeps the shell after claude exits, so a pane without claude or codex is normally a finished
// session. But a session is also agent-less in the moment between `tmux new-session` and launch.sh
// `exec`ing the agent, and a reconcile tick landing in that moment killed a launch before it started
// (the session never came up and could not be resumed). So a pane is a husk only once it is older than
// the launch window: bindWhenUp waits LAUNCH_WINDOW_MS for the agent, and reports a launch that never
// comes up itself, so nothing younger is ever reaped and nothing that failed to start goes unreported.
//
// Pure, so it is testable off the Pi; index.js reads the panes into it.

export const LAUNCH_WINDOW_MS = 120_000;

/** `created` is tmux's session_created in ms (0 when unknown, which counts as old). */
export function isHusk({ alive, created }, now = Date.now()) {
  if (alive) return false;
  return !(created > 0 && now - created < LAUNCH_WINDOW_MS);
}

/**
 * Whether a failed `tmux kill-session` of a husk failed only because the session is already gone: its
 * shell exited on its own between the listing and the kill, and when it was the last session the tmux
 * server exited with it. Gone is the outcome the kill was for, so that is not a failure.
 */
export function alreadyGone(err) {
  return /can't find session|no server running/i.test(String(err?.stderr || err?.message || ''));
}
