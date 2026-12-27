// Signed desk commands. Anything holding the Supabase service key can insert a `desk_commands` row, and a
// row is a Claude session with whatever prompt it carries, so the machines that run sessions (this
// orchestrator on the Mac, pi-desk on the Pi and the Fly desk) act only on a row whose `token` was signed by
// one of the machines that start sessions.
//
// Each signer holds its own Ed25519 seed (32 bytes, base64url): DESK_SIGNING_KEY in its environment, or the
// file ~/.config/desk/signing-key. SIGNERS below is every public half; a new signer, or a rotated key, is a
// change here. The hub signs with its HUB_SIGNING_KEY (status-hub lib/rowsign.js), the same token format.
//
// A token is `desk_commands.v1.<id>.<kind>.<payload digest>.<epoch ms>.<nonce>.<signature>`. The digest is
// sha256 of the payload in canonical JSON (keys sorted at every level), because Postgres stores jsonb with
// its own key order. The table holds tokens unique.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SIGNERS = {
  hub: 'aDWiIQMeNCUiCkqINVpkCum50X5EGY_o3fpWOt5cYDI',
  mac: 'KQPbuIYRXeIUWUYPm4bl72Z2rPbJkl0NL_AUq5TJ2pE',
  pi: '_dfKZMf-z0_B9p6jM5HipJIBWpVr3E-zhPy8IOLcYUo',
  'fly-worker': '5JxbfQI2lz67rnsAc_5l9L3bq7FrleVafZhxz8GSM68',
  'fly-desk': 'vMol7QAp-aROOsHyoHkt0vag-hYXrIB2eM_EgLe8J9k',
  responder: 'MDATlPFw-JRbJq3BsMORZW63Tzs-dfeoVGMv-NXHXnk',
};

// How old a token may be when a consumer reads it. Long enough for a row to sit while its machine wakes;
// a replayed legitimate row (status set back to pending) can re-run only something asked for this recently.
export const MAX_AGE_MS = 60 * 60e3;

const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_ED25519 = Buffer.from('302a300506032b6570032100', 'hex');

export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? 'null' : canonical(x))).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort()
      .map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}

export const payloadDigest = (payload) =>
  crypto.createHash('sha256').update(canonical(payload === undefined ? null : payload)).digest('base64url');

/** This machine's seed, or null when it has none. */
export function signingKey(env = process.env, home = os.homedir()) {
  if (env.DESK_SIGNING_KEY) return env.DESK_SIGNING_KEY.trim();
  try { return fs.readFileSync(path.join(home, '.config/desk/signing-key'), 'utf8').trim(); } catch { return null; }
}

/** The token for a row `{id, kind, payload}`. Throws without a key: an unsigned row is refused anyway. */
export function signCommand({ id, kind, payload }, { key = signingKey(), now = Date.now() } = {}) {
  const seed = Buffer.from(String(key || ''), 'base64url');
  if (seed.length !== 32) throw new Error('no desk signing key (DESK_SIGNING_KEY or ~/.config/desk/signing-key)');
  for (const f of [id, kind]) if (!/^[A-Za-z0-9_:-]+$/.test(String(f))) throw new Error(`unsignable field ${JSON.stringify(f)}`);
  const priv = crypto.createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: 'der', type: 'pkcs8' });
  const body = ['desk_commands', 'v1', id, kind, payloadDigest(payload), String(now), crypto.randomBytes(12).toString('base64url')].join('.');
  return `${body}.${crypto.sign(null, Buffer.from(body), priv).toString('base64url')}`;
}

/** The row with its token added: what every insert sends. */
export const signedRow = (row, opts) => ({ ...row, token: signCommand(row, opts) });

/** `{signer}` when a signer in `signers` signed this row as it stands, else `{refused: why}`. */
export function checkCommand(row, { signers = SIGNERS, now = Date.now() } = {}) {
  const tok = row?.token;
  if (!tok) return { refused: 'unsigned' };
  const parts = String(tok).split('.');
  if (parts.length !== 8) return { refused: 'malformed token' };
  const sig = parts.pop();
  if (parts[0] !== 'desk_commands' || parts[1] !== 'v1') return { refused: 'token is for another table' };
  if (parts[2] !== String(row.id) || parts[3] !== String(row.kind)) return { refused: 'token is for another command' };
  if (parts[4] !== payloadDigest(row.payload)) return { refused: 'payload changed after signing' };
  const at = Number(parts[5]);
  if (!Number.isInteger(at)) return { refused: 'malformed token' };
  if (Math.abs(now - at) > MAX_AGE_MS) return { refused: 'token is stale' };
  const body = Buffer.from(parts.join('.'));
  for (const [signer, pub] of Object.entries(signers)) {
    try {
      const key = crypto.createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(pub, 'base64url')]), format: 'der', type: 'spki' });
      if (crypto.verify(null, body, key, Buffer.from(sig, 'base64url'))) return { signer };
    } catch { /* a malformed signature is a bad signature */ }
  }
  return { refused: 'bad signature' };
}

// On: a session host claims a refused row (so no other host acts on it either), marks it, and reports it.
// Off, a row that would be refused is only logged and still runs; that is for rolling out a new signer.
export const ENFORCE = true;
const noted = new Set();

/** Signed by a machine that may sign, unchanged, and only too old to run: MAX_AGE_MS passed while its machine was off. */
export function genuineButStale(row, { signers = SIGNERS, now = Date.now() } = {}) {
  if (checkCommand(row, { signers, now }).refused !== 'token is stale') return false;
  return !!checkCommand(row, { signers, now: Number(String(row.token).split('.')[5]) }).signer;
}

/** True when the consumer must not act on `cmd`. Every drain calls it on every pending row before anything else.
 *  `keep(cmd, why)` saves the words of one that is genuine and only too old to run (a dead letter). */
export async function refuseUnsigned(cmd, { claim, finish, keep, log = console, enforce = ENFORCE, signers, now } = {}) {
  const v = checkCommand(cmd, { ...(signers ? { signers } : {}), ...(now ? { now } : {}) });
  if (!v.refused) return false;
  if (!enforce) {
    if (!noted.has(cmd.id)) {
      if (noted.size > 500) noted.clear();
      noted.add(cmd.id);
      log.log(`[desk] ${cmd.id} (${cmd.kind}) would be refused: ${v.refused}`);
    }
    return false;
  }
  if (await claim(cmd.id)) {
    await finish(cmd.id, 'error', `refused: ${v.refused}`);
    if (genuineButStale(cmd, { ...(signers ? { signers } : {}), ...(now ? { now } : {}) })) {
      log.error(`[desk] ${cmd.id} (${cmd.kind}) waited past ${Math.round(MAX_AGE_MS / 60e3)} minutes for its machine and was not run`);
      if (keep) await keep(cmd, `not run: ${v.refused}`);
    } else log.error(`[desk] refused ${cmd.id} (${cmd.kind}): ${v.refused}; no session host signed it`);
  }
  return true;
}
