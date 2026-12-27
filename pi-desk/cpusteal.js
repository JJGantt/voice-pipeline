// Fly's CPU throttle. A shared-cpu VM bursts on a credit; once busy sessions have spent it, Fly holds
// the machine to 1/16 of each core and the rest of the time it wanted shows as steal. Everything here then
// takes many times longer (0.2 s of work took 16 s), and pushes to the hub time out. It heals when the
// load drops, so it is an occurrence (counted, watched), once per episode.
import fs from 'node:fs';

const WINDOW_MS = 5 * 60e3;
const RAISE = 0.25;   // share of the machine's time withheld over the window
const CLEAR = 0.05;   // well under RAISE, so a level hovering at the line is one episode

/** { steal, total } in ticks from /proc/stat's first line, or null when it is not there. */
export function parseSteal(text) {
  const m = String(text).match(/^cpu\s+([\d ]+)/m);
  const f = m ? m[1].trim().split(/\s+/).map(Number).slice(0, 8) : [];   // guest time is already in user
  return f.length === 8 ? { steal: f[7], total: f.reduce((a, b) => a + b, 0) } : null;
}

export function createStealWatch({ read = () => fs.readFileSync('/proc/stat', 'utf8'), now = Date.now, log = console } = {}) {
  const samples = [];
  let raised = false, unreadable = false;
  /** One reading, taken on the heartbeat: the percent withheld over the last 5 min, or null before there is one. */
  return function sample({ sessions } = {}) {
    let s = null, why = 'no cpu line';
    try { s = parseSteal(read()); } catch (e) { why = e.message; }
    if (!s) {
      if (!unreadable) log.error('[cpusteal] reading /proc/stat:', why);
      unreadable = true;
      return null;
    }
    unreadable = false;
    const t = now();
    samples.push({ t, ...s });
    // Keeps the newest reading at least a window old, so the span judged is never shorter than the window.
    while (samples.length > 2 && samples[1].t <= t - WINDOW_MS) samples.shift();
    const first = samples[0];
    if (t - first.t < WINDOW_MS || s.total <= first.total) return null;
    const share = (s.steal - first.steal) / (s.total - first.total);
    if (!raised && share > RAISE) {
      raised = true;
      log.warn(`[cpusteal] Fly withheld ${Math.round(share * 100)}% of this machine's CPU over 5 min: its burst credit is spent (${sessions ?? '?'} sessions running)`);
    } else if (raised && share < CLEAR) {
      raised = false;
      log.log(`[cpusteal] CPU is back: ${Math.round(share * 100)}% withheld over 5 min`);
    }
    return Math.round(share * 100);
  };
}
