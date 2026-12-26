// Which hub-* tmux sessions exist, for liveSessions (sessions.js).
//
// "No server running" is a real answer: nothing is running. Any other failure (a timeout under memory
// pressure, a killed tmux) is NOT an answer, and must never be read as "nothing is running": the tick
// would mark every resident session evicted while it is still at work, and admission would count an
// empty machine and launch past the memory limit. So one retry, then a throw that callers surface.

const NO_SERVER = /no server running|error connecting/i;

/** `run(cmd, args, opts)` resolves `{ stdout }` or rejects like execFile; `warn` gets the first miss. */
// "No server running" is also what a LIVE server answers once its socket file is deleted, so before
// believing it, `revive` (tmux.js reviveLostSocket) looks for one and makes it recreate the socket.
export async function listHubSessions(run, { retryMs = 1000, warn = console.warn, revive = async () => [] } = {}) {
  let last;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // session_created is the ONE authoritative start time. The database row's `started` is not: a row
      // can be deleted and recreated, which resets it to now and then wrongly excludes the session's own
      // (older) transcript from adoption. tmux knows when the session actually began.
      // Space-separated, not tab: tmux 3.3 (Debian bookworm, the Fly image) prints a tab in a format as
      // `_`, which glued the two fields into one name. Neither field can contain a space.
      const { stdout } = await run('tmux', ['list-sessions', '-F', '#{session_name} #{session_created}'], { timeout: 10000 });
      return stdout.split('\n').map((l) => l.trim()).filter(Boolean)
        .map((l) => { const [n, c] = l.split(' '); return { n, created: Number(c) * 1000 || 0 }; })
        .filter((x) => x.n.startsWith('hub-'));
    } catch (e) {
      if (NO_SERVER.test(String(e.stderr || ''))) {
        if (attempt === 0 && (await revive().catch(() => [])).length) continue;
        return [];
      }
      const how = e.killed ? ` (killed by ${e.signal || 'timeout'})` : '';
      if (attempt === 0) {
        warn(`[pi-desk] tmux list-sessions failed${how}, retrying: ${e.message}`);
        await new Promise((r) => setTimeout(r, retryMs));
      } else {
        last = new Error(`tmux list-sessions failed twice${how}: ${e.message}`);
      }
    }
  }
  throw last;
}

/**
 * What runs in each pane of session `name`: `{ command, pid }`. A session that ended since it was listed has
 * none. Any other failure is retried once and then thrown, for the reason above: a session read as having no
 * agent in it is killed as finished.
 */
export async function listPanes(run, name, { retryMs = 1000, warn = console.warn } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const { stdout } = await run('tmux', ['list-panes', '-t', name, '-F', '#{pane_current_command} #{pane_pid}'], { timeout: 10000 });
      return stdout.split('\n').map((l) => l.trim()).filter(Boolean)
        .map((l) => { const [command, pid] = l.split(' '); return { command, pid: Number(pid) || null }; });
    } catch (e) {
      if (/can't find session/i.test(String(e.stderr || '')) || NO_SERVER.test(String(e.stderr || ''))) return [];
      const how = e.killed ? ` (killed by ${e.signal || 'timeout'})` : '';
      if (attempt) throw new Error(`tmux list-panes for ${name} failed twice${how}: ${e.message}`);
      warn(`[pi-desk] tmux list-panes for ${name} failed${how}, retrying: ${e.message}`);
      await new Promise((r) => setTimeout(r, retryMs));
    }
  }
}
