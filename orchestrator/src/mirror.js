// Keeping a session's transcript on the other machine, so it can be picked up there.
//
// A Claude session is not process state — it is an append-only file plus a working directory — so
// handing one over is copying that file and resuming it. What makes it work is a single rewrite:
// every absolute path in the transcript carries the source machine's home, and the destination's is
// different (/Users/jaredgantt vs /home/jaredgantt). Rewritten, the session resumes with its full
// conversation and the same id; unrewritten, it points at a directory that does not exist.
//
// ONLY THE TAIL IS UPLOADED. Transcripts here reach 16MB and a turn adds tens of KB, so each mirror
// writes `<claude_session_id>/<offset>.part` and the destination concatenates the parts in offset
// order. `desk_sessions.mirror_offset` is how much is already up. Every part costs the destination a
// request, so once a conversation has COMPACT_AT parts they are folded back into as few as fit
// (compactFromFile).
//
// NO PART IS LARGER THAN MAX_PART. Storage refuses any object over the project's 50 MiB file size limit
// (413 EntityTooLarge), and a week-long transcript passes that, so a tail and a compaction are both
// cut into parts at most maxPart() long. One whole-file part per conversation would fail every compaction
// from then on and re-send the whole file on every write.
//
// Both desk consumers use this — it is shared, not copied, because the two halves of a transfer have
// to agree byte for byte on what a mirrored transcript is.
import diagnostics from 'node:diagnostics_channel';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { projectDir } from './transcripts.js';

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://felyggqjjhltwokdfhop.supabase.co';
const BUCKET = 'transcripts';
const MIRROR_FETCHES = 16;   // parallel part downloads in mirrorDown
// Under the project's 50 MiB storage file size limit (Supabase dashboard > Storage > Settings), with room.
// MIRROR_MAX_PART overrides it, for the tests.
const maxPart = () => Number(process.env.MIRROR_MAX_PART) || 40 * 1024 * 1024;
const key = () => process.env.SUPABASE_KEY || '';
const auth = (extra = {}) => ({ apikey: key(), Authorization: `Bearer ${key()}`, ...extra });
// Offsets are the sort key, and lexical order has to match numeric order.
const partName = (offset) => `${String(offset).padStart(12, '0')}.part`;

/** The homes a transcript can have been written under. Rewriting is what makes it portable. */
const HOMES = ['/Users/jaredgantt', '/home/jaredgantt', '/data/home'];   // the Mac, the Pi, Fly

/** Rewrite every path in a transcript to this machine's home. Whole path segments only: `/data/home`
 * is short enough to begin another name (`/data/homepage`). */
export function localize(text) {
  const here = os.homedir();
  let out = text;
  for (const h of HOMES) {
    if (h !== here) out = out.replace(new RegExp(`${h.replace(/[/.]/g, '\\$&')}(?![A-Za-z0-9_.-])`, 'g'), () => here);
  }
  return out;
}

// What Claude Code writes when it is sent C-c mid-turn — which is how pi-desk closes a session it moves
// for doing heavy work (sessions.js evict). Left in place, these tell the resumed session that THE USER
// rejected the step and to "STOP and wait", which outweighs any system note and halts the work the move
// exists to let it finish.
const REJECTED = "The user doesn't want to proceed with this tool use.";
const INTERRUPTED = '[Request interrupted by user';
const NOTIFICATION = '<task-notification>';
const NAMES = { mac: 'the Mac', pi: 'the Pi', fly: 'Fly' };
const movedResult = (from, to) => `Not finished: the session was moved from ${NAMES[from] || 'another machine'} to `
  + `${NAMES[to] || 'this machine'} while this was running, and everything it had started there was stopped. `
  + 'Jared did not reject or interrupt it. Run it again here.';
const movedInterrupt = (from) => `[Cut off by the move from ${NAMES[from] || 'another machine'}, not by Jared]`;

/**
 * Rewrite the interrupt records the move left at the end of a transcript into what actually happened.
 *
 * Only the cut-off turn is touched. Usually that is the trailing run after the last assistant record,
 * but C-c does not always end the process's turns: a background task that finished just before the
 * close queues a notification, and Claude Code answers it with one more turn on the old machine before
 * it exits, obeying the "STOP" it was just handed. So the interrupt may sit behind turns that a
 * `<task-notification>` started, and those are skipped to reach it. An assistant record with no
 * notification between it and an interrupt means the session answered that interrupt itself, so it was
 * not the move's and is left alone; so is anything before a prompt Jared typed.
 */
export function unmarkMoveInterrupt(text, { from = 'pi', to = 'mac' } = {}) {
  const lines = text.split('\n');
  let changed = false;
  let hit = false;            // the cut-off turn's records have been reached
  let answered = false;       // an assistant record since the last notification, scanning backwards
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim()) continue;
    let rec;
    try { rec = JSON.parse(lines[i]); } catch { continue; }
    if (rec.type === 'assistant') {
      if (hit) break;
      answered = true;
      continue;
    }
    const c = rec.type === 'user' ? rec.message?.content : null;
    if (!Array.isArray(c) && typeof c !== 'string') continue;
    const texts = typeof c === 'string' ? [c] : c.filter((b) => b.type === 'text').map((b) => b.text || '');
    const results = typeof c === 'string' ? [] : c.filter((b) => b.type === 'tool_result');
    const isInterrupt = texts.some((t) => t.startsWith(INTERRUPTED))
      || results.some((b) => (typeof b.content === 'string' ? b.content.startsWith(REJECTED)
        : Array.isArray(b.content) && b.content.some((x) => x.text?.startsWith(REJECTED))));
    if (!isInterrupt) {
      if (texts.length && texts.every((t) => t.trimStart().startsWith(NOTIFICATION))) { answered = false; continue; }
      if (results.length) continue;
      if (hit || texts.some((t) => t.trim())) break;   // a prompt Jared typed: nothing before it is the move's
      continue;
    }
    if (answered) break;
    hit = true;
    if (typeof c === 'string') rec.message.content = movedInterrupt(from);
    else {
      for (const b of c) {
        if (b.type === 'text' && b.text?.startsWith(INTERRUPTED)) b.text = movedInterrupt(from);
        if (b.type !== 'tool_result') continue;
        if ((typeof b.content === 'string' && b.content.startsWith(REJECTED))
            || (Array.isArray(b.content) && b.content.some((x) => x.text?.startsWith(REJECTED)))) {
          b.content = typeof b.content === 'string' ? movedResult(from, to) : [{ type: 'text', text: movedResult(from, to) }];
        }
      }
    }
    if (typeof rec.toolUseResult === 'string') rec.toolUseResult = movedResult(from, to);   // "User rejected tool use"
    lines[i] = JSON.stringify(rec);
    changed = true;
  }
  return changed ? lines.join('\n') : text;
}

// How far this process has uploaded each conversation, and the upload in flight for it. Both
// consumers mirror one conversation from more than one place (the transcript watcher as it is written,
// the reconcile tick when it is idle, a close or a move), and parts are keyed by the offset they start
// at, so two uploads from the same stale offset would leave overlapping parts. One upload at a time per
// conversation, each starting where the last one ended, keeps the parts contiguous.
const uploadedTo = new Map();
const inFlight = new Map();
/** How far this process has uploaded a conversation: past the row's `mirror_offset` when that write failed. */
export const mirroredTo = (claudeId) => uploadedTo.get(claudeId) || 0;
// Parts each conversation has in storage, as this process last knew it (listed once, then counted).
const partCount = new Map();
const COMPACT_AT = 20;

// A transcript passes 100 MB and the Pi's disk gives it up at ~30 MB/s, so no upload reads one whole or with
// a blocking read: that stops the host for the length of it, the 5s liveness beat (live.js) included. Uploads
// work on a source, `read(at, len)`, and hold one part in memory at a time.
const bufferSource = (buf) => ({ read: async (at, len) => buf.subarray(at, at + len) });

async function withFile(file, fn) {
  const fh = await fs.promises.open(file, 'r');
  try {
    return await fn({ read: async (at, len) => {
      const buf = Buffer.allocUnsafe(len);
      for (let got = 0; got < len;) {
        const { bytesRead } = await fh.read(buf, got, len - got, at + got);
        if (!bytesRead) throw new Error(`${file} ended at ${at + got}, before ${at + len}: rewritten during the read`);
        got += bytesRead;
      }
      return buf;
    } });
  } finally { await fh.close(); }
}

/** The byte after the last newline in `[lo, hi)` of `src`, or -1 when there is none. */
async function afterLastNewline(src, lo, hi, chunk = 64 * 1024) {
  for (let end = hi; end > lo;) {
    const at = Math.max(lo, end - chunk);
    const nl = (await src.read(at, end - at)).lastIndexOf(0x0a);
    if (nl >= 0) return at + nl + 1;
    end = at;
  }
  return -1;
}

/**
 * Where to cut bytes `[from, end)` of `src` into parts of at most `cap` bytes: `[{ at, len }]`. Each cut
 * falls after a newline when one is in reach, so a part holds whole records where it can. The cuts depend
 * only on the bytes before them, so as an append-only transcript grows its earlier full parts keep the
 * same offsets and sizes, which is what lets a compaction skip the ones already up. Only the bytes around
 * each cut are read.
 */
export async function cuts(src, from, end, cap = maxPart()) {
  const out = [];
  for (let at = from; at < end;) {
    let len = Math.min(cap, end - at);
    if (at + len < end) {
      const nl = await afterLastNewline(src, at, at + len);
      if (nl >= 0) len = nl - at;
    }
    out.push({ at, len });
    at += len;
  }
  return out;
}

// Each connection's age and how many requests it has carried, for the report below.
const sockets = new WeakMap();   // socket -> { born, requests }
diagnostics.subscribe('undici:client:connected', ({ socket }) => { sockets.set(socket, { born: Date.now(), requests: 0 }); });
diagnostics.subscribe('undici:client:sendHeaders', ({ socket }) => { const s = sockets.get(socket); if (s) s.requests++; });

const SEND_TRIES = 3;
const RETRY_WAIT_MS = 300;

// Storage's end sometimes closes a connection while an upload is being written to it (EPIPE, `other side
// closed`), and `fetch` never repeats a POST by itself. Every request sent here can be repeated safely (a part is
// an upsert of the same bytes at the same name, a delete names its objects), so one that got no answer is sent again
// at once: a session closing or moving has no later tick to rely on. Each drop is an occurrence.
//
// `fetch failed` says nothing by itself: undici puts the socket's own error in `cause`. This adds it, with the
// request, its size, how long it ran and the connection it was on, on a SECOND line: the ops reporter fingerprints
// a warning by its first line, so the detail reaches the responder without splitting the count or missing its watch.
async function send(what, url, init = {}, bytes = 0) {
  const pathname = new URL(url).pathname;
  for (let tried = 1; ; tried++) {
    const t0 = Date.now();
    let on = null;
    const seen = ({ request, socket }) => { if (request.path === pathname && request.method === init.method) on = sockets.get(socket); };
    diagnostics.subscribe('undici:client:sendHeaders', seen);
    try { return await fetch(url, init); }
    catch (e) {
      const c = e.cause;
      const why = c ? [c.code, c.message].filter(Boolean).join(' ') || String(c) : 'none given';
      const conn = on ? `request ${on.requests} on a connection opened ${Math.round((Date.now() - on.born) / 1000)} s ago` : 'no connection made';
      const detail = `${what}: cause ${why}; ${bytes} bytes, after ${Date.now() - t0} ms; ${conn}`;
      if (tried >= SEND_TRIES) { e.message += `\n${detail}; try ${tried} of ${SEND_TRIES}`; throw e; }
      console.warn(`[mirror] a storage request got no answer, sending it again: ${e.message}\n${detail}`);
    } finally { diagnostics.unsubscribe('undici:client:sendHeaders', seen); }
    await new Promise((r) => setTimeout(r, RETRY_WAIT_MS * tried));
  }
}

async function putPart(claudeId, offset, body, what) {
  const res = await send(what, `${SUPABASE_URL}/storage/v1/object/${BUCKET}/${claudeId}/${partName(offset)}`, {
    method: 'POST',
    headers: auth({ 'Content-Type': 'application/x-ndjson', 'x-upsert': 'true' }),
    body,
  }, body.length);
  if (!res.ok) throw new Error(`${what} ${res.status}: ${(await res.text()).slice(0, 160)}`);
}

/**
 * Upload every whole line written since `offset`. Returns the offset the mirror now reaches, or null
 * when there was nothing to upload.
 *
 * Only whole lines: a transcript is appended one JSON record per line, and a read can land in the
 * middle of one being written. The tail is cut at the last newline and the returned offset is the byte
 * after it, so the half-written record goes up whole with the next upload instead of as two halves.
 *
 * A file that has SHRUNK was rewritten under us (a compaction), so the parts already up describe a
 * transcript that no longer exists — they are dropped and the whole file goes again.
 */
export function mirrorUp(claudeId, transcriptPath, offset = 0) {
  const next = (inFlight.get(claudeId) || Promise.resolve()).catch(() => {})
    .then(() => uploadTail(claudeId, transcriptPath, offset));
  inFlight.set(claudeId, next);
  next.then(() => {}, () => {}).then(() => { if (inFlight.get(claudeId) === next) inFlight.delete(claudeId); });
  return next;
}

async function uploadTail(claudeId, transcriptPath, offset) {
  let st;
  try { st = fs.statSync(transcriptPath); }
  catch (e) { if (e.code !== 'ENOENT') console.warn('[mirror] stat of %s:', transcriptPath, e.message); return null; }
  if (!st.isFile()) return null;
  const asked = Number(offset) || 0;
  // The caller's offset comes from a row that may not have been written since this process last uploaded.
  let from = Math.max(asked, uploadedTo.get(claudeId) || 0);
  if (st.size < from) { await mirrorReset(claudeId); from = 0; }
  const reached = () => (from > asked ? from : null);
  if (st.size === from) return reached();

  const to = await withFile(transcriptPath, async (src) => {
    const end = await afterLastNewline(src, from, st.size);
    if (end < 0) return null;   // nothing but a line still being written

    // From the start, the file IS the mirror: whatever is up was written from another copy of it (a
    // machine with a different home path, whose byte offsets are not this file's: `mirrorOffsetAfterDown`),
    // so it is replaced whole and not appended to.
    if (from === 0) {
      await replaceParts(claudeId, src, end, { force: true });
      uploadedTo.set(claudeId, end);
      return end;
    }

    // In order, each counted as it lands, so a failure part-way leaves the mirror contiguous to there.
    for (const c of await cuts(src, from, end)) {
      await putPart(claudeId, c.at, await src.read(c.at, c.len), 'mirrorUp');
      uploadedTo.set(claudeId, c.at + c.len);
      const n = partCount.get(claudeId);
      partCount.set(claudeId, n == null ? (await parts(claudeId)).length : n + 1);
    }
    return end;
  });
  if (to === null) return reached();
  if (from === 0) return to;
  // Every part is one request for whoever resumes it, ~0.4s each, so a week-long session that had
  // left hundreds of parts took minutes to move. Past COMPACT_AT parts the file is folded back into
  // as few parts as maxPart() allows.
  const n = partCount.get(claudeId);
  if (n >= COMPACT_AT) await compactFromFile(claudeId, transcriptPath, to);
  return to;
}

/**
 * Replace a conversation's parts with as few as fit: the transcript's first `to` bytes, from the local
 * file. Every new part is written BEFORE anything is deleted, last offset first, so at each moment the
 * parts in storage still cover the transcript without a gap; `assemble` drops what an overlapping part
 * repeats, so a reader listing in between gets the same transcript either way.
 */
async function compactFromFile(claudeId, transcriptPath, to) {
  await withFile(transcriptPath, (src) => replaceParts(claudeId, src, to));
}

/** Make the stored parts exactly bytes `[0, end)` of `src`, in as few parts as fit. */
async function replaceParts(claudeId, src, end, { force = false } = {}) {
  const plan = await cuts(src, 0, end);
  const have = new Map((await listParts(claudeId)).map((o) => [o.name, o.size]));
  // A full part already up from an earlier compaction has the same name and size: its bytes are the
  // same, since the transcript only grows, so it is not sent again. `force` is for parts written from
  // another copy of the transcript, where the same name and size say nothing about the bytes.
  for (const c of [...plan].reverse()) {
    if (!force && have.get(partName(c.at)) === c.len) continue;
    await putPart(claudeId, c.at, await src.read(c.at, c.len), 'mirror compact');
  }
  const keep = new Set(plan.map((c) => partName(c.at)));
  const stale = [...have.keys()].filter((n) => !keep.has(n));
  if (stale.length) {
    const del = await send('mirror compact delete', `${SUPABASE_URL}/storage/v1/object/${BUCKET}`, {
      method: 'DELETE',
      headers: auth({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ prefixes: stale.map((n) => `${claudeId}/${n}`) }),
    });
    if (!del.ok) throw new Error(`mirror compact delete ${del.status}: ${(await del.text()).slice(0, 160)}`);
  }
  partCount.set(claudeId, plan.length);
}

/**
 * Compact a mirror from what is in storage, for a conversation with no local file here — a parked
 * session that will not upload again until it is resumed. Returns how many parts it had.
 */
export async function mirrorCompact(claudeId) {
  const chunks = await fetchParts(claudeId);
  if (chunks.length > 1) {
    const whole = assemble(chunks);
    await replaceParts(claudeId, bufferSource(whole), whole.length);
  }
  return chunks.length;
}

/** Whether anything has been mirrored for a conversation — whether it can be resumed elsewhere. */
export async function mirrorHas(claudeId) {
  return (await parts(claudeId)).length > 0;
}

/** Every part uploaded for a session, in offset order. */
async function parts(claudeId) {
  return (await listParts(claudeId)).map((o) => o.name);
}

/** Every part with its size in bytes (null when storage did not say), in offset order. */
async function listParts(claudeId) {
  const res = await send('mirror list', `${SUPABASE_URL}/storage/v1/object/list/${BUCKET}`, {
    method: 'POST',
    headers: auth({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ prefix: claudeId, limit: 1000, sortBy: { column: 'name', order: 'asc' } }),
  });
  if (!res.ok) throw new Error(`mirror list ${res.status}: ${(await res.text()).slice(0, 160)}`);
  return (await res.json())
    .filter((o) => o.name.endsWith('.part'))
    .map((o) => ({ name: o.name, size: Number.isFinite(Number(o.metadata?.size)) ? Number(o.metadata.size) : null }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** Throw the mirror away — used when a transcript is rewritten under us. */
export async function mirrorReset(claudeId) {
  uploadedTo.delete(claudeId);
  partCount.delete(claudeId);
  let names;
  try { names = await parts(claudeId); }
  catch (e) { console.error(`[mirror] listing ${claudeId}'s parts to reset them:`, e.message); return; }
  if (!names.length) return;
  const res = await send('mirror reset', `${SUPABASE_URL}/storage/v1/object/${BUCKET}`, {
    method: 'DELETE',
    headers: auth({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ prefixes: names.map((n) => `${claudeId}/${n}`) }),
  });
  if (!res.ok) console.error(`[mirror] deleting ${claudeId}'s parts answered ${res.status}: ${(await res.text()).slice(0, 160)}`);
}

/**
 * The transcript the parts describe, `[{ at, buf }]` in offset order. A part that starts before the end
 * of the ones before it repeats bytes they already hold (an upload made from an offset a row had not
 * caught up to), so only what it adds past that end is kept.
 */
export function assemble(chunks) {
  const out = [];
  let end = 0;
  for (const { at, buf } of chunks) {
    const skip = Number.isFinite(at) ? Math.max(0, end - at) : 0;
    if (skip >= buf.length) continue;
    out.push(skip ? buf.subarray(skip) : buf);
    end = (Number.isFinite(at) ? Math.max(at, end) : end) + buf.length - skip;
  }
  return Buffer.concat(out);
}

/** Every part of a conversation's mirror, `[{ at, buf }]` in offset order. */
async function fetchParts(claudeId) {
  const names = await parts(claudeId);
  // In parallel, so a mirror with many parts (one not compacted yet) still comes down in seconds.
  // Each part keeps its slot, because `assemble` relies on offset order.
  const chunks = new Array(names.length);
  let next = 0;
  const fetchSome = async () => {
    while (next < names.length) {
      const i = next++;
      const res = await send(`mirrorDown ${names[i]}`, `${SUPABASE_URL}/storage/v1/object/${BUCKET}/${claudeId}/${names[i]}`, { headers: auth() });
      if (!res.ok) throw new Error(`mirrorDown ${names[i]} ${res.status}`);
      chunks[i] = { at: Number.parseInt(names[i], 10), buf: Buffer.from(await res.arrayBuffer()) };
    }
  };
  await Promise.all(Array.from({ length: Math.min(MIRROR_FETCHES, names.length) }, fetchSome));
  return chunks;
}

// A transcript passes 100 MB, and as ONE string its path rewrite needs several times that in heap, which is
// more than the Pi's session host has: it dies taking the session over, and the session runs nowhere. So the
// rewrite goes piece by piece, each cut after a newline.
const PIECE = 4 * 1024 * 1024;
// The end of the transcript that `unmarkMoveInterrupt` is given: far more than one cut-off turn's records.
const MOVE_TAIL = 16 * 1024 * 1024;

/** `buf` in order as `{ raw, out }` pieces of whole lines, `out` being `raw` rewritten for this machine. With
 *  `move` (`{ from, to }`), the interrupt records a mid-turn move left at the end are rewritten too. */
export function* localizedPieces(buf, move = null, { piece = PIECE, tail = MOVE_TAIL } = {}) {
  const after = (at) => { const nl = at >= buf.length ? -1 : buf.indexOf(10, at); return nl < 0 ? buf.length : nl + 1; };
  const tailAt = !move ? buf.length : buf.length <= tail ? 0 : after(buf.length - tail);
  for (let at = 0; at < buf.length;) {
    const last = at >= tailAt;
    const end = last ? buf.length : Math.min(tailAt, after(at + piece - 1));
    const raw = buf.subarray(at, end);
    const text = localize(raw.toString('utf8'));
    yield { raw, out: Buffer.from(last ? unmarkMoveInterrupt(text, move) : text, 'utf8') };
    at = end;
  }
}

/**
 * Assemble a mirrored transcript into this machine's project directory for `cwd`, ready to resume.
 *
 * Returns the file's path, or null if nothing has been mirrored — the honest answer for a session that
 * never wrote a whole line, and far better than resuming an empty one.
 */
export async function mirrorDown(claudeId, cwd, { movedMidTurn = false, from = 'pi', to = 'mac' } = {}) {
  const mirrored = assemble(await fetchParts(claudeId));
  if (!mirrored.length) return null;
  const dir = projectDir(cwd);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${claudeId}.jsonl`);
  // Beside the file and renamed over it, so a machine that dies part way leaves the transcript it had.
  const part = `${file}.${process.pid}.part`;
  const fd = fs.openSync(part, 'w', 0o600);
  let same = true;
  try {
    for (const { raw, out } of localizedPieces(mirrored, movedMidTurn ? { from, to } : null)) {
      if (same && !out.equals(raw)) same = false;
      for (let n = 0; n < out.length;) n += fs.writeSync(fd, out, n);
    }
    fs.closeSync(fd);
    fs.renameSync(part, file);
  } catch (e) {
    fs.rmSync(part, { force: true });
    throw e;
  }
  // What this process knew of the mirror was about an earlier stay of the conversation here.
  uploadedTo.delete(claudeId);
  partCount.delete(claudeId);
  if (same) rewritten.delete(claudeId); else rewritten.add(claudeId);
  return file;
}

// Conversations whose local file, as mirrorDown wrote it, is not byte for byte what the mirror holds.
const rewritten = new Set();

/**
 * The `mirror_offset` for a session just resumed from `mirrorDown`'s `file`. Parts are named by the byte
 * offset they start at IN THE FILE THEY WERE READ FROM, and the home path rewritten on the way down is a
 * different length on each machine (as are the records of a mid-turn move), so this file's offsets are not
 * the mirror's: a tail appended at this file's size would start inside the mirror's range, and `assemble`
 * would drop the start of it as overlap. Such a session starts from 0, which makes its first upload
 * replace the mirror with this file. A file identical to the mirror carries on from its size.
 */
export function mirrorOffsetAfterDown(claudeId, file) {
  return rewritten.has(claudeId) ? 0 : fs.statSync(file).size;
}
