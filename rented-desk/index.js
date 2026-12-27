// The rented Mac's session host. README.md says what it may do and why; host.js holds the rules.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { starter, readNote, sandboxed } from './claude.js';
import { database } from './db.js';
import { Host } from './host.js';
import { loginExpiresAt } from '../orchestrator/src/login.js';
import { workspace } from './work.js';

const ops = createRequire(import.meta.url)('../orchestrator/src/ops_report.cjs');
ops.install({ machine: 'mac-rented', service: 'rented-desk' });

const HOME = os.homedir();
const TICK_MS = 30e3;
const BACKSTOP_MS = 5 * 60e3;     // behind the bell
const RELISTEN_MS = 30e3;
const env = Object.fromEntries(fs.readFileSync(path.join(HOME, '.config/rented-desk/login.env'), 'utf8').split('\n')
  .filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]));
const git = process.env.GIT_BIN || path.join(HOME, '.local/nightly/tools/bin/git');

const db = database(env);
const work = workspace({
  root: path.join(HOME, 'rented-desk'), git, remote: 'git@github.com:JJGantt/non-local-frame.git',
  sshCommand: `ssh -i ${HOME}/.ssh/nightly_deploy -o IdentitiesOnly=yes -o BatchMode=yes -o UserKnownHostsFile=${new URL('./github-host-key', import.meta.url).pathname}`, upload: db.upload,
  confine: sandboxed(HOME),
});
const exec = promisify(execFile);
async function freePct() {
  try {
    const n = Number((await exec('/usr/bin/memory_pressure', ['-Q'], { timeout: 10e3 })).stdout.match(/free percentage:\s*(\d+)/)?.[1] ?? NaN);
    return Number.isFinite(n) ? n : null;   // 0% free is a reading, and the one that matters most
  }
  catch (e) { console.error(`[rented-desk] reading free memory: ${e.message}`); return null; }
}
const start = starter({ home: HOME, bin: path.join(HOME, '.local/bin/claude'), gitBin: git, note: readNote() });
const host = new Host({ db, start, work, freePct, loginExpires: loginExpiresAt, relisten: () => { listen(); } });

// A pass that fails is done again by the next one, so one failure is a warning and the second in a row an error.
let bad = 0;
const guard = async (what, fn) => {
  try { await fn(); bad = 0; return true; } catch (e) {
    bad += 1;
    (bad > 1 ? console.error : console.warn)(`[rented-desk] ${what}: ${e.message}`);
    return false;
  }
};

let healthy = false, listenedAt = 0;
const listen = () => {
  listenedAt = Date.now();
  return guard('listening for commands', () => db.listen((id) => { host.rang(id); guard('taking commands', () => host.drain()); },
    (ok) => { healthy = ok; host.channel(ok ? Date.now() : 0); if (ok) guard('taking commands', () => host.drain()); }));
};

await db.signIn();
// The first fetch of the repo takes minutes, which no sender waits for: until it is done nothing says this
// machine can take work, only that the host is alive.
const warming = setInterval(() => ops.beat(60), TICK_MS);
try { await work.warm(); } finally { clearInterval(warming); }
await host.recover();
await listen();
console.log('[rented-desk] up');

let backstopAt = Date.now();
let ticking = false;
setInterval(async () => {
  if (ticking) return;            // the beat stops with the loop
  ticking = true;
  try {
    if (!healthy && Date.now() - listenedAt > RELISTEN_MS) await listen();
    // The net under the bell, close behind it while the channel is down.
    if (!healthy || Date.now() - backstopAt > BACKSTOP_MS) {
      backstopAt = Date.now();
      guard('taking commands', () => host.drain());   // not awaited: a slow launch must not stop the beat
      work.sweep(new Set((await db.sessions()).map((s) => s.session)));
    }
    if (await guard('its beat', () => host.tick())) ops.beat(60);
  } catch (e) { console.error(`[rented-desk] loop: ${e.message}`); } finally { ticking = false; }
}, TICK_MS);

// Asked to stop (a deploy, a restart): the sessions end with it. Their rows keep saying `working`, which is how the
// next start knows to carry them on.
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    console.log(`[rented-desk] ${sig}: stopping ${host.running.size} session(s)`);
    const all = [...host.running.values()];
    host.running.clear();
    await Promise.all(all.map((s) => s.proc.stop()));
    process.exit(0);
  });
}
