// One session is one `claude -p` process that reads messages as JSON lines and writes its events the same way, so
// a finished turn is an event rather than something read off a screen. It runs under sandbox.sb.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const HERE = path.dirname(new URL(import.meta.url).pathname);

/** The command that puts another under sandbox.sb. */
export const sandboxed = (home) => ['/usr/bin/sandbox-exec', '-D', `HOME=${home}`, '-f', path.join(HERE, 'sandbox.sb')];

// The built-in tools a session gets, named: left open, the list includes ones that act through his Claude account
// anywhere (RemoteTrigger, SendMessage, PushNotification, CronCreate).
export const TOOLS = ['Bash', 'BashOutput', 'KillShell', 'Read', 'Write', 'Edit', 'Glob', 'Grep', 'NotebookEdit', 'WebFetch', 'WebSearch', 'Task', 'TodoWrite'];

export function claudeArgs({ session, model, resume, note }) {
  return ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--replay-user-messages',
    resume ? '--resume' : '--session-id', session, '--model', model,
    '--settings', path.join(HERE, 'settings.json'), '--setting-sources', 'user,project', '--strict-mcp-config', '--tools', TOOLS.join(','),
    '--append-system-prompt', note];
}

/** Named one by one: nothing the host was started with reaches a session by accident. */
export function claudeEnv({ home, session, gitBin, extraPath = [] }) {
  return {
    HOME: home, USER: path.basename(home), LOGNAME: path.basename(home), SHELL: '/bin/zsh', LANG: 'en_US.UTF-8', TZ: 'America/New_York',
    TMPDIR: process.env.TMPDIR || '/tmp',
    PATH: [path.dirname(gitBin), ...extraPath, `${home}/.local/node/bin`, `${home}/.local/bin`, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    HUB_SESSION_ID: `hub-non-local-frame-${session}`,
    SUPABASE_ENV: `${home}/.config/non-local-frame/frame-mac.env`,
    GIT_SSH_COMMAND: `ssh -i ${home}/.ssh/nightly_deploy -o IdentitiesOnly=yes -o UserKnownHostsFile=${path.join(HERE, 'github-host-key')}`,
    NLF_ENVS: `${home}/.cache/rented-desk-envs`,   // non-local-frame bin/pyenv: the default is another job's folder
    // The Claude login is his whole account: without this a session also gets the connectors on it (mail, calendar).
    ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    DISABLE_AUTOUPDATER: '1',
  };
}

/** Feed one line of claude's output to `on`. */
export function readEvent(line, on) {
  let e;
  try { e = JSON.parse(line); } catch { return on.odd?.(line); }
  if (e.type === 'user' && e.isReplay && e.uuid) return on.took(e.uuid);
  if (e.type === 'result') return on.result(e.is_error ? `${e.result || (e.errors || []).join('; ') || e.subtype}` : e.result, e);
  return undefined;
}

export const starter = ({ home, bin, gitBin, note, log = console, spawnFn = spawn }) => ({ session, dir, model, resume }, on) => {
  const child = spawnFn(sandboxed(home)[0], [...sandboxed(home).slice(1), bin, ...claudeArgs({ session, model, resume, note })],
    { cwd: dir, env: claudeEnv({ home, session, gitBin }), stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '', gone = false;
  const ended = new Promise((r) => { child.once('close', r); child.once('error', r); });
  const exit = (why) => { if (!gone) { gone = true; on.exit(why); } };
  readline.createInterface({ input: child.stdout }).on('line', (l) => readEvent(l, {
    ...on,
    result: (text, e) => on.result(text, !!e.is_error),
    odd: (x) => log.warn(`[rented-desk] ${session}: a line that is not JSON: ${x.slice(0, 200)}`),
  }));
  child.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
  child.stdin.on('error', (e) => log.error(`[rented-desk] ${session}: writing to claude: ${e.message}`));
  child.once('error', (e) => exit(`claude did not start: ${e.message}`));
  child.once('close', (code, sig) => exit(`exit ${code ?? sig}${err ? `: ${err.trim().slice(-300)}` : ''}`));
  const write = (o) => child.stdin.write(`${JSON.stringify(o)}\n`);
  return {
    send: (id, text) => write({ type: 'user', uuid: id || randomUUID(), message: { role: 'user', content: [{ type: 'text', text }] } }),
    interrupt: () => write({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'interrupt' } }),
    stop: async () => {
      child.stdin.end();
      child.kill('SIGTERM');
      const t = setTimeout(() => child.kill('SIGKILL'), 10e3);
      await ended;
      clearTimeout(t);
    },
  };
};

export const readNote = () => fs.readFileSync(path.join(HERE, 'session-note.txt'), 'utf8').trim();
