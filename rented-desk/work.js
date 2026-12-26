// Each session's own checkout, and what it committed on its way back. GitHub gives this Mac a key that can only
// read non-local-frame (its plan cannot protect `main` of a private repo), so commits leave as a git bundle put in the
// `rented-desk` bucket, which non-local-frame's bin/take-rented fetches and checks on another machine.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);

/** Read a file a session could have swapped for a link to something only the host may read. */
function readPlain(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try { return fs.readFileSync(fd); } finally { fs.closeSync(fd); }
}

export function workspace({ root, git, remote, sshCommand, upload, confine = [], maxBytes = 25 * 1024 * 1024, log = console }) {
  const bare = path.join(root, 'non-local-frame.git');
  const dirOf = (session) => path.join(root, 'sessions', session);
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(sshCommand ? { GIT_SSH_COMMAND: sshCommand } : {}) };
  // A session can write its checkout's config, and git runs programs a config names (hooks, filters, fsmonitor). So
  // git in a checkout runs under the session's own sandbox (`confine`): what it starts gets no further than the session.
  const run = async (dir, ...args) => {
    const [cmd, ...before] = dir === bare ? [git] : [...confine, git];
    return (await exec(cmd, [...before, '-C', dir, '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args],
      { env, timeout: 180e3, maxBuffer: 16 * 1024 * 1024 })).stdout.trim();
  };
  const sent = new Map();

  /** The one copy fetched from GitHub, which every checkout is made from. */
  async function warm() {
    fs.mkdirSync(path.join(root, 'sessions'), { recursive: true });
    if (fs.existsSync(bare)) return;
    fs.rmSync(`${bare}.new`, { recursive: true, force: true });      // one cut off half way
    await exec(git, ['clone', '--bare', '-q', '--single-branch', '--branch', 'main', remote, `${bare}.new`], { env, timeout: 1800e3 });
    fs.renameSync(`${bare}.new`, bare);
  }

  return {
    warm,
    async prepare(session) {
      await warm();
      const dir = dirOf(session);
      if (fs.existsSync(path.join(dir, '.git'))) return dir;
      await run(bare, 'fetch', '-q', '--no-tags', 'origin', '+refs/heads/main:refs/heads/main');
      // Its own repository rather than a worktree, so one session cannot rewrite another's refs or config.
      await exec(git, ['clone', '-q', '--no-hardlinks', '--branch', 'main', bare, dir], { env, timeout: 180e3 });
      await run(dir, 'remote', 'set-url', 'origin', remote);
      await run(dir, 'checkout', '-q', '-b', 'rented');
      await run(dir, 'config', 'user.name', 'rented-mac');
      await run(dir, 'config', 'user.email', 'rented-mac@users.noreply.github.com');
      return dir;
    },

    /** Send the commits `main` does not have. Returns the label its reply carries, or null when there is nothing new. */
    async handBack(session) {
      const dir = dirOf(session);
      if (!fs.existsSync(path.join(dir, '.git'))) return null;
      const dirty = (await run(dir, 'status', '--porcelain')).split('\n').filter(Boolean).length;
      const uncommitted = dirty ? `uncommitted: ${dirty} files` : null;
      const n = Number(await run(dir, 'rev-list', '--count', 'origin/main..HEAD'));
      if (!n) return uncommitted;
      const sha = await run(dir, 'rev-parse', 'HEAD');
      if (sent.get(session) === sha) return uncommitted;
      const file = path.join(root, 'sessions', `${session}.bundle`);
      await run(dir, 'update-ref', 'refs/heads/rented', sha);
      await run(dir, 'bundle', 'create', '-q', file, 'origin/main..refs/heads/rented');
      try {
        const size = fs.statSync(file).size;
        if (size > maxBytes) throw new Error(`the bundle is ${Math.round(size / 1048576)} MB, over the ${Math.round(maxBytes / 1048576)} MB it may be`);
        await upload(`${session}/${sha}.bundle`, readPlain(file));
      } finally { fs.rmSync(file, { force: true }); }
      sent.set(session, sha);
      log.log(`[rented-desk] ${session}: sent ${n} commit(s) up to ${sha.slice(0, 12)}`);
      return [`bin/take-rented ${session} (${n} commit${n === 1 ? '' : 's'}, ${sha.slice(0, 12)})`, uncommitted].filter(Boolean).join('\n');
    },

    /** Checkouts of sessions that no longer exist anywhere. */
    sweep(known) {
      let dirs = [];
      try { dirs = fs.readdirSync(path.join(root, 'sessions')); } catch { return; }   // none made yet
      for (const d of dirs) if (!known.has(d.replace(/\.bundle$/, ''))) { fs.rmSync(dirOf(d), { recursive: true, force: true }); log.log(`[rented-desk] removed the checkout of ${d}`); }
    },
  };
}
