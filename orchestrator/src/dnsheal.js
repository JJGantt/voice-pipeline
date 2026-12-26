// The Mac's resolver can hold a wrong "no such name" for one hostname after a wake: getaddrinfo answers
// ENOTFOUND in milliseconds with no query sent, while every DNS server answers the name and other names
// resolve. Every process on the Mac then fails to reach that host until the cached answer expires, and
// restarting them does not help. Flushing the cache takes root (`killall -HUP mDNSResponder`); a change of
// the DNS configuration drops it too, and turning Tailscale's DNS off and on again is one that needs no
// password and leaves the Wi-Fi up.
//
// Called by the presence beat (repos.js) on each failure, so there is no timer here.
import dns from 'node:dns';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const TAILSCALE = '/Applications/Tailscale.app/Contents/MacOS/Tailscale';
const RETRY_MS = 300000;

// Asks the DNS servers themselves, past the system's cache.
async function askServers(host) {
  const r = new dns.promises.Resolver({ timeout: 2000, tries: 1 });
  return (await r.resolve4(host)).length > 0;
}
const askSystem = async (host) => !!(await dns.promises.lookup(host)).address;

async function usesTailscaleDns() {
  const { stdout } = await run(TAILSCALE, ['debug', 'prefs'], { timeout: 5000 });
  return JSON.parse(stdout).CorpDNS === true;
}
// One detached shell does both halves, so the setting comes back on even if this process is killed between.
const resetDns = () => run('/bin/sh', ['-c',
  `"${TAILSCALE}" set --accept-dns=false; sleep 3; "${TAILSCALE}" set --accept-dns=true`], { detached: true });

export function createDnsHeal({ platform = process.platform, servers = askServers, system = askSystem,
  tailscaleDns = usesTailscaleDns, reset = resetDns, now = Date.now, log = console } = {}) {
  let last = -Infinity, busy = false;
  // Resolves to 'fixed', 'failed', or null when this failure is not a stale cached answer.
  return async function heal(host, code) {
    if (platform !== 'darwin' || code !== 'ENOTFOUND' || busy || now() - last < RETRY_MS) return null;
    busy = true;
    const ok = (f) => f(host).catch(() => false);   // a failed lookup is the answer, not an error
    try {
      if (!await ok(servers) || await ok(system)) return null;   // offline, or already right again
      last = now();
      if (!await tailscaleDns()) throw new Error('Tailscale DNS is off, so there is nothing to reset');
      await reset();
      if (!await ok(system)) throw new Error('still not found after the reset');
      // An occurrence: repaired, and counted so a Mac that keeps doing this is seen.
      log.warn(`[dns] cleared a wrong cached "no such name" for ${host}`);
      return 'fixed';
    } catch (e) {
      log.error(`[dns] ${host} is cached as "no such name" and could not be cleared\n${e.message}`);
      return 'failed';
    } finally { busy = false; }
  };
}
