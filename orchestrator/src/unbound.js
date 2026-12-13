// A launched session that never bound a conversation: slow to come up, stuck, or gone (commands.js).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { screenOfTty } from './applescript.js';

const exec = promisify(execFile);

/**
 * A launch whose session never opened a conversation. When nothing is left on the tab, it never started
 * or exited early, and checkLaunch (applescript.js) reports that, so this is a plain line. When the
 * agent IS still on the tab, it is either slow to come up (a machine under heavy load has been measured
 * taking 3.5 minutes to write its session record, with a blank screen all that time) or stuck before its
 * first turn (a sign-in screen, a model or plan notice, a prompt waiting for a key). So it is watched for
 * up to SLOW_START_MS more: one that comes up is bound and counted as an occurrence (a slow start), and
 * one still not up is an error, with the screen, which is the only record of why.
 */
export const SLOW_START_MS = 10 * 60 * 1000;
export async function reportUnbound(agent, tty, sessionId, { look = null, bind = null, startedAt = Date.now(), onTab: probe = onTabOf, screen: readScreen = screenOfTty, slowMs = SLOW_START_MS } = {}) {
  const marker = agent === 'codex' ? 'codex' : 'claude';
  if (!(await probe(tty)).includes(marker)) return console.log(`[commands] no ${agent} came up on ${tty} for ${sessionId} (checkLaunch reports it)`);
  if (look && bind) {
    const s = await look({ attempts: Math.max(1, Math.ceil(slowMs / 5000)), delayMs: 5000 });
    if (s) {
      console.warn(`[commands] ${sessionId}: ${agent} on ${tty} came up slowly (${Math.round((Date.now() - startedAt) / 1000)} s after launch)`);
      return bind(s);
    }
    if (!(await probe(tty)).includes(marker)) return console.log(`[commands] ${agent} on ${tty} for ${sessionId} exited before opening a conversation`);
  }
  let screen = '';
  try { screen = String(await readScreen(tty)); }
  catch (e) { screen = `(screen unreadable: ${e.message})`; }
  const tail = screen.split('\n').map((l) => l.trimEnd()).filter(Boolean).slice(-15).join('\n');
  console.error(`[commands] ${sessionId}: ${agent} is running on ${tty} but never opened a conversation; its screen:\n${tail}`);
}

/** What is running on a terminal, as `ps` command lines. */
async function onTabOf(tty) {
  try { return (await exec('ps', ['-t', tty.replace(/^\/dev\//, ''), '-o', 'command='], { timeout: 10000 })).stdout; }
  catch (e) { return String(e.stdout || ''); }   // ps exits 1 when the tty has nothing on it
}
