// A session the Mac launches in the BACKGROUND runs headless, in a tmux session on a private server, the
// way the Pi and Fly run theirs: nothing opens on the screen. A session on the screen is never in tmux:
// it runs straight in a Terminal window (applescript.js openFreshTab with `show`), so moving one between
// the two restarts it with its whole conversation (commands.js `show_session`).
//
// A tmux pane has a tty of its own, and the tty is the handle the rest of the orchestrator keeps
// (`desk_sessions.tty`, discover.js, checkLaunch). So a headless session is the same row as a tab
// session, and only the things done TO a tty differ: typing into it, closing it, clearing its husk,
// reading its screen. Each of those in applescript.js asks `tmuxNameForTty` first.
//
// A private server on its own socket (SOCKET) with its own config (../tmux.conf) keeps these apart from
// any tmux Jared runs by hand and from his ~/.tmux.conf. From a shell:
// `tmux -S ~/.local/state/voice-orchestrator/desk.sock attach -t <mac-…>`.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { closeProcess } from './exit.js';

const execFileP = promisify(execFile);
// In the home folder, never tmux's default /private/tmp/tmux-<uid>: that folder has been deleted while the
// server ran (macOS clears old files from /private/tmp), which leaves every session unreachable.
export const SOCKET = path.join(os.homedir(), '.local/state/voice-orchestrator/desk.sock');

// launchd gives the orchestrator no locale, and without a UTF-8 one tmux prints a tab in a format as
// `_` and mangles non-ASCII text pasted into a session. `-u` and LANG fix both; the server hands LANG
// on to every pane, so claude there runs in UTF-8 as it does in a Terminal tab.
const env = { ...process.env, LANG: process.env.LANG || 'en_US.UTF-8' };
const CONF = new URL('../tmux.conf', import.meta.url).pathname;
const base = ['-u', '-S', SOCKET, '-f', CONF];
const runTmux = (args) => execFileP('tmux', [...base, ...args], { timeout: 10000, env })
  .then((r) => r.stdout.trim());

export const NO_SERVER = /no server running|error connecting/i;

/**
 * Pids of live tmux SERVERS on socket `label` (a path for `-S <path>`, a name for `-L <name>`, null for
 * the default socket) in `ps -ax -o pid=,command=` output. A server keeps the argv of the detached `new-session -d` that started it;
 * the client that ran that command exits at once, so only servers match. Nothing attached (a hand-run
 * `tmux attach` or a `new-session` without -d) matches, which matters because SIGUSR1 kills a client.
 */
export function serverPidsIn(psOut, label) {
  const pids = [];
  for (const line of String(psOut).split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(.*)$/);
    if (!m) continue;
    const argv = m[2].split(/\s+/);
    if (!/(^|\/)tmux$/.test(argv[0])) continue;
    const ni = argv.indexOf('new-session');
    if (ni < 0 || !argv.slice(ni).includes('-d')) continue;
    const head = argv.slice(0, ni);
    const si = head.indexOf('-S'); // tmux takes -S over -L
    const li = head.indexOf('-L');
    const sock = si >= 0 ? head[si + 1] : li >= 0 ? head[li + 1] : null;
    if (sock === label) pids.push(Number(m[1]));
  }
  return pids;
}

let lastRevive = 0;
/**
 * The socket file of a tmux server can be deleted while the server runs (anything clearing the tmp
 * directory). Every client then answers "no server running" while the server and all its sessions
 * live on, unreachable: follow-ups fall through, screens read empty, liveness reads zero. SIGUSR1 makes
 * the server recreate its socket (tmux(1), "If the socket is accidentally removed").
 *
 * A server that is only just STARTING looks the same: it is in the process list, with the client that
 * started it, a moment before its socket answers. So the socket is asked again for up to 3 s, and only a
 * server there from first to last with no answer in between is signalled and reported.
 *
 * Returns the pids found, whether signalled or answering by themselves, so the caller runs its command
 * again; empty when no server is running, the normal case. Signals at most once a minute per process.
 */
export async function reviveLostSocket(label, { ps = () => execFileP('ps', ['-ax', '-o', 'pid=,command='], { maxBuffer: 1 << 24 }).then((r) => r.stdout),
  kill = (pid) => process.kill(pid, 'SIGUSR1'), now = Date.now, report = console.error,
  answers = () => socketAnswers(label), wait = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  if (now() - lastRevive < 60000) return [];
  const found = serverPidsIn(await ps(), label);
  if (!found.length) return [];
  for (let i = 0; i < 6; i++) {
    await wait(500);
    if (await answers()) return found;
  }
  const still = serverPidsIn(await ps(), label);
  const pids = found.filter((p) => still.includes(p));
  if (!pids.length || now() - lastRevive < 60000) return []; // gone, or another call signalled it meanwhile
  lastRevive = now();
  for (const pid of pids) { try { kill(pid); } catch { /* exited since ps */ } }
  report(`[tmux] the tmux server on socket ${label || 'default'} (pid ${pids.join(', ')}) was running but its socket was gone, so its sessions were unreachable; sent SIGUSR1 to recreate it`);
  await wait(300);
  return pids;
}
/** Whether a server answers on socket `label` (as serverPidsIn names it). Any answer but "no server" counts. */
const socketAnswers = (label) => execFileP('tmux',
  [...(label ? [label.includes('/') ? '-S' : '-L', label] : []), 'list-sessions'], { timeout: 10000, env })
  .then(() => true, (e) => !NO_SERVER.test(String(e.stderr || '')));
export const _resetRevive = () => { lastRevive = 0; };

/** One tmux command on the desk server; a lost socket is revived and the command run once more. */
const tmux = async (args) => {
  try { return await runTmux(args); }
  catch (e) {
    if (!NO_SERVER.test(String(e.stderr || ''))) throw e;
    const revived = await reviveLostSocket(SOCKET).catch((x) => { console.error('[tmux] socket revive failed:', x.message); return []; });
    if (!revived.length) throw e;
    return runTmux(args);
  }
};

/** The tmux session whose pane is on `tty`, or null (also when no server is running). */
export async function tmuxNameForTty(tty) {
  if (!tty) return null;
  let out;
  try { out = await tmux(['list-panes', '-a', '-F', '#{pane_tty}\t#{session_name}']); }
  catch (e) {
    // No server running is the normal case when no headless session is open.
    if (!NO_SERVER.test(String(e.stderr || ''))) console.error('[tmux] list-panes failed:', e.message);
    return null;
  }
  const hit = out.split('\n').map((l) => l.split('\t')).find(([t]) => t === tty);
  return hit ? hit[1] : null;
}

/**
 * Run `shellCmd` in a new detached tmux session called `name`. Returns "tmux\t<tty>", the shape
 * runInNewTerminal returns, so callers record the tty the same way.
 *
 * An interactive login zsh, as a Terminal tab is, so the session sees the same PATH and profile. The
 * session ends when the command does: there is no shell left behind to clear.
 */
export async function runInTmux(name, shellCmd) {
  fs.mkdirSync(path.dirname(SOCKET), { recursive: true, mode: 0o700 }); // tmux does not make it for -S
  await tmux(['new-session', '-d', '-s', name, '-x', '200', '-y', '50', '--', '/bin/zsh', '-lic', shellCmd]);
  const tty = await tmux(['display-message', '-p', '-t', `=${name}:`, '#{pane_tty}']);
  return `tmux\t${tty}`;
}

/**
 * Put `text` in tmux paste buffer `buf`, read from stdin (`load-buffer -`). Never `set-buffer <text>`:
 * a command's arguments travel to the tmux server in one message, which tmux caps at about 16 KB, so a
 * long dictated follow-up fails with "command too long". stdin has no such limit. `baseArgs` picks the
 * server (the Mac's private SOCKET; pi-desk passes none, for the default one).
 */
export function loadTmuxBuffer(baseArgs, buf, text, { env: e = env, timeout = 10000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn('tmux', [...baseArgs, 'load-buffer', '-b', buf, '-'], { env: e, stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    const t = setTimeout(() => { p.kill(); reject(new Error(`tmux load-buffer timed out after ${timeout} ms`)); }, timeout);
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (x) => { clearTimeout(t); reject(x); });
    p.on('close', (code) => {
      clearTimeout(t);
      if (code === 0) resolve();
      else reject(new Error(`tmux load-buffer exited ${code}: ${err.trim()}`));
    });
    p.stdin.end(text);
  });
}

/**
 * Type `line` into the session and press Enter. Bracketed paste (`-p`), so a long or multi-line
 * message lands in the composer whole and the Enter after it submits; the same as pi-desk `typeInto`.
 * Whether it was submitted is the caller's to confirm from the transcript.
 */
export async function sendToTmux(name, line) {
  const buf = `od-${name}`;
  await loadTmuxBuffer(base, buf, line);
  await tmux(['paste-buffer', '-p', '-r', '-d', '-b', buf, '-t', `=${name}:`]);
  await new Promise((r) => setTimeout(r, 300));
  await tmux(['send-keys', '-t', `=${name}:`, 'Enter']);
}

/** Press `keys` (tmux key names: `Escape`, `C-c`) in the session's pane. */
export const keysTmux = (name, ...keys) => tmux(['send-keys', '-t', `=${name}:`, ...keys]);

/** The pane's visible screen as plain text. */
export const screenTmux = (name) => tmux(['capture-pane', '-p', '-t', `=${name}:`]);

/**
 * End the session: `/exit` first, which flushes the transcript, then SIGTERM if the process `pid` ignored
 * that, then the tmux session goes. Resolves once the process has exited; throws if it will not.
 */
export async function closeTmux(name, pid) {
  await closeProcess(pid, {
    ask: () => tmux(['send-keys', '-t', `=${name}:`, '/exit', 'Enter'])
      .catch((e) => console.warn('[tmux] /exit into %s failed, falling back to SIGTERM:', name, e.message)),
    last: () => killTmux(name),
  });
  await killTmux(name);
}

export const killTmux = (name) => tmux(['kill-session', '-t', `=${name}`]).catch(() => {});
