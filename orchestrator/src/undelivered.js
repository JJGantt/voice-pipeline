// A message a machine accepted for a session is in the conversation that carries on, once, or it is
// reported. Both halves of a takeover check it, on every host:
//
//   the machine TAKING OVER (`resume_mirrored`: an evacuation, the hub's and data-layer's failover, a
//   transfer) compares the commands that carried words to the conversation (`desk_commands`) with the
//   mirrored transcript, and sends the ones that are missing with the resume (`recoverUndelivered`);
//
//   the machine that LOST the session, when it comes back and closes its own copy (fencing), compares
//   the prompts in its transcript that never went up with what was carried, and reports any left over
//   (`reportUncarried`). That covers words no command holds, typed at the keyboard or in the Claude app.
//
// A mirror ends where the last upload did, so words accepted just before a machine lost its network are
// in its own transcript and nowhere else, while their command already reads `done`. `desk_sessions.working`
// does not show it either: the write that sets it at the start of the turn needs the same network.
import fs from 'node:fs';
import { turnStart, resolvePrompt, flatten, fromHim } from './transcripts.js';
import { localize } from './mirror.js';
import { withAttachments, awaitSubmitted } from './handoff.js';
import { MOVED_DEAD_MARKER, DESK_WORKER } from './route.js';
import { machineName } from './movednote.js';

// A command's words can reach the transcript this long after the command was created (a dialog holds a
// follow-up for up to 5 minutes, and a resume pulls and launches first), so one created this long before
// the mirror's last record can still be missing from it.
const DELIVERY_MAX_MS = 10 * 60 * 1000;
const SKEW_MS = 5000;              // the clocks of the machine that wrote the transcript and of the database
const SOURCE_STALE_MS = 45 * 1000; // a heartbeat is every 30 s
const SENT_CHECK_MS = 3 * 60 * 1000;
const KINDS = ['follow_up', 'resume_session', 'resume_mirrored', 'open_session'];
// Prompts the hosts themselves send to restart a turn (route.js, movednote.js): nobody's words.
const MARKER = /^\[(Your machine \(|This machine \(|Moved from )/;

const words = (text) => flatten(localize(resolvePrompt(String(text || '').replace(/\x1b/g, '')).prompt || ''));
const needleOf = (text) => words(text).slice(0, 200);
const ms = (t) => (t ? Date.parse(t) : NaN);
// Words this module joined into one prompt (`promptWith`), so one record can hold several messages.
const JOINED = /<dispatch-note>[^<]*not in the conversation when it moved here/;

/**
 * Whether a prompt a session read is the message `needle`. A host may put a note before the words (a stale
 * checkout, pictures) or the report directive after them. Short words are matched whole: "yes" is inside
 * many longer messages, and one of those is not it.
 */
function holds({ text, joined }, needle) {
  if (!needle) return false;
  if (needle.length >= 40 || joined) return text.includes(needle);
  return text === needle || text.endsWith(` ${needle}`) || text.startsWith(`${needle} [When you have finished this work`);
}
/** What identifies a command's message: its words, or its first picture's name when it has none. */
const keyOf = (p) => needleOf(p.prompt) || flatten(localize(p.attachments?.[0] || ''));

/**
 * What a transcript's records say was put to the model: `said` is every prompt it read (`{ at, text }`),
 * `queued` every one still waiting behind a turn when the records end, `lastAt` the last record's time.
 * Queued words are NOT in the conversation: a resumed session does not get the queue back.
 */
export function promptsIn(lines) {
  const said = [];
  let queued = [];
  let firstAt = NaN, lastAt = NaN;
  for (const l of lines) {
    if (!l.trim()) continue;
    let d;
    try { d = JSON.parse(l); } catch { continue; }   // the cut first line of a tail, or one still being written
    const at = ms(d.timestamp);
    if (Number.isFinite(at)) {
      if (!Number.isFinite(firstAt)) firstAt = at;
      if (!(lastAt >= at)) lastAt = at;
    }
    if (d.type === 'user') {
      const p = turnStart(d)?.prompt;
      if (p) said.push({ at, text: words(p), joined: JOINED.test(l) });
    } else if (d.type === 'attachment' && d.attachment?.type === 'queued_command') {
      const p = d.attachment.prompt;
      const text = typeof p === 'string' ? p : Array.isArray(p) ? p.map((b) => b?.text || '').join('\n') : '';
      if (fromHim(text)) said.push({ at, text: words(text) });
    } else if (d.type === 'queue-operation') {
      if (d.operation === 'enqueue') queued.push({ at, text: words(d.content), his: fromHim(d.content) });
      else if (d.operation === 'dequeue') queued.shift();
      else if (d.operation === 'remove') {
        const i = queued.findIndex((q) => q.text === words(d.content));
        queued.splice(Math.max(i, 0), 1);
      } else if (d.operation === 'popAll') queued = [];
    }
  }
  return { said, queued: queued.filter((q) => q.his), firstAt, lastAt };
}

function readFrom(file, from, to) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.max(0, to - from));
    const n = fs.readSync(fd, buf, 0, buf.length, from);
    return buf.subarray(0, n).toString('utf8');
  } finally { fs.closeSync(fd); }
}

/** `promptsIn` over the end of a transcript, reaching back far enough to hold `DELIVERY_MAX_MS` of it.
 *  Read from the end because a transcript here passes 80 MB. `whole` when it reached the beginning. */
export function transcriptEnd(file, { chunk = 4 * 1024 * 1024 } = {}) {
  const size = fs.statSync(file).size;
  for (let want = chunk; ; want *= 2) {
    const from = Math.max(0, size - want);
    const got = promptsIn(readFrom(file, from, size).split('\n'));
    if (from === 0 || got.firstAt <= got.lastAt - 2 * DELIVERY_MAX_MS) return { ...got, whole: from === 0 };
  }
}

const msgOf = (c) => c.payload?.msg || c.id;
const hasWords = (c) => !!String(c.payload?.prompt || '').trim() || c.payload?.attachments?.length > 0;

/** Whether the message command `c` carried is among `said`. */
function isSaid(said, c) {
  const pictureOnly = !needleOf(c.payload.prompt);
  return said.some((s) => s.at >= ms(c.created) - SKEW_MS && holds(pictureOnly ? { ...s, joined: true } : s, keyOf(c.payload)));
}

/**
 * Which of `commands` carried words that the transcript (`end`, from transcriptEnd) does not hold. `rows` is every
 * desk_sessions row of the conversation; `current` the command resuming it, whose own words are already
 * on their way; `sourceDead` whether the machine it left has stopped answering, which is what makes a
 * command it claimed and never finished this machine's to deal with.
 */
export function missingFrom(end, commands, { claudeId, rows, current = null, sourceDead = false }) {
  const ids = new Set(rows.map((r) => r.id));
  const launches = new Set(rows.map((r) => r.command_id).filter(Boolean));
  const seen = new Set(current && hasWords(current) ? [msgOf(current)] : []);
  const out = [];
  for (const c of [...commands].sort((a, b) => ms(a.created) - ms(b.created))) {
    const p = c.payload || {};
    if (c.id === current?.id || !KINDS.includes(c.kind) || !hasWords(c)) continue;
    if (!(c.kind === 'open_session' ? launches.has(c.id) : ids.has(p.session) || p.claude_session_id === claudeId)) continue;
    // Handed on, its words travel in the command it became; refused or failed, its sender was told.
    if (c.status === 'done' ? /^handed to /.test(c.detail || '') : !(c.status === 'running' && sourceDead)) continue;
    // Before this conversation began (`/clear` in the same session): said in the one before it. A message is
    // `done` once its transcript holds it, so one done before the first record here was in the last one; the
    // prompt a session was launched with was too, when this conversation began with a `/clear`.
    if (end.whole && (c.kind === 'open_session' ? end.said[0]?.text === '/clear'
      : ms(c.created) < end.firstAt - DELIVERY_MAX_MS
        || (c.kind === 'follow_up' && c.status === 'done' && ms(c.updated) < end.firstAt))) continue;
    if (seen.has(msgOf(c)) || isSaid(end.said, c)) continue;
    seen.add(msgOf(c));
    out.push(c);
  }
  return out;
}

const clock = (iso) => new Date(iso).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' });

/**
 * The prompt to resume with: the recovered words (`lost`, `[{ created, prompt }]`, oldest first), then the
 * ones this resume was already carrying. His words are what shows; what the session needs to know about
 * them goes in a <dispatch-note>, which every surface cuts and which has to come last (transcripts.js).
 */
export function promptWith(lost, carried, from) {
  if (!lost.length) return carried || null;
  const marker = carried && MARKER.test(carried) ? carried : null;
  const n = lost.length;
  const note = `${marker ? `${marker} ` : ''}${n === 1 ? 'The message above' : `The first ${n} messages above`} `
    + `(sent ${lost.map((l) => clock(l.created)).join(', ')}) reached this session on ${machineName(from)} but `
    + `${n === 1 ? 'was' : 'were'} not in the conversation when it moved here. Some of the work may already have been `
    + 'started there, so check before repeating anything that changes something.';
  return [...lost.map((l) => l.prompt), marker ? null : carried, `<dispatch-note>${note}</dispatch-note>`]
    .filter(Boolean).join('\n\n');
}

/**
 * On the machine taking a conversation over, with its mirrored transcript in `file`: `{ prompt, msg,
 * carried }` to resume with. `sb(path, init)` is the host's REST call. A command the dead machine left
 * `running` is claimed first, so its own sweep, if it comes back, does not send the words a second time.
 * A check that cannot be made is reported and never holds up the resume.
 */
export async function recoverUndelivered({ sb, cmd, file, prompt = null, here, label, log = console, fetchPictures = withAttachments }) {
  const p = cmd.payload || {};
  const claudeId = p.claude_session_id;
  const as = { prompt, msg: p.msg || cmd.id, carried: [] };
  let lost;
  try {
    const end = transcriptEnd(file);
    if (!Number.isFinite(end.lastAt)) throw new Error('the mirrored transcript has no dated record');
    const since = new Date(Math.min(end.lastAt, ...end.queued.map((q) => q.at)) - DELIVERY_MAX_MS).toISOString();
    const rows = await sb(`desk_sessions?claude_session_id=eq.${encodeURIComponent(claudeId)}&select=id,command_id`) || [];
    const names = rows.map((r) => `"${r.id}"`).join(',');
    const launches = rows.map((r) => r.command_id).filter(Boolean).join(',');
    const commands = await sb(`desk_commands?created=gte.${encodeURIComponent(since)}&kind=in.(${KINDS.join(',')})&status=in.(done,running)`
      + `&or=${encodeURIComponent(`(payload->>claude_session_id.eq.${claudeId}`
        + `${names ? `,payload->>session.in.(${names})` : ''}${launches ? `,id.in.(${launches})` : ''})`)}`
      + '&select=id,kind,status,claimed_by,created,updated,detail,payload&order=created.asc') || [];
    const sourceDead = p.evacuated === true || (commands.some((c) => c.status === 'running') && await silent(sb, p.from));
    lost = missingFrom(end, commands, { claudeId, rows, current: cmd, sourceDead });
  } catch (e) {
    log.error(`[${label}] could not check ${claudeId} for messages lost in its move from ${p.from || 'another machine'}: ${e.message}`);
    return as;
  }
  const carried = [];
  let restart = false;
  for (const c of lost) {
    try {
      if (c.status === 'running' && !(await claimFrom(sb, c, here))) continue;
      const said = String(c.payload.prompt || '').trim();
      if (MARKER.test(said)) { restart = true; continue; }
      if (said.startsWith('/')) {
        // Sent as part of a prompt it would be read as text and not run.
        log.error(`[${label}] ${said.split(/\s/)[0]} sent to ${claudeId} (${c.id}) was lost in its move from ${p.from || 'another machine'} and was not run again`);
        continue;
      }
      carried.push({ id: c.id, created: c.created, msg: msgOf(c), prompt: await fetchPictures(c.payload.prompt, c.payload) });
    } catch (e) {
      log.error(`[${label}] message ${msgOf(c)} (${c.id}) for ${claudeId} is missing from the conversation and could not be sent again: ${e.message}`);
    }
  }
  const base = prompt || (restart ? MOVED_DEAD_MARKER(p.from || 'the last one') : null);
  if (!carried.length) return { ...as, prompt: base };
  // The device whose message came last sees its own words turn up by id; a follow-up riding along is later still.
  const msg = prompt && !MARKER.test(prompt) ? as.msg : carried.at(-1).msg;
  return { prompt: promptWith(carried, base, p.from), msg, carried };
}

async function silent(sb, machine) {
  const worker = DESK_WORKER[machine];
  if (!worker) return false;
  const row = (await sb(`worker_presence?worker=eq.${worker}&select=last_seen`))?.[0];
  return !row || Date.now() - ms(row.last_seen) > SOURCE_STALE_MS;
}

const patchCommand = (sb, filter, body) => sb(`desk_commands?${filter}`, {
  method: 'PATCH', headers: { Prefer: 'return=representation' },
  body: JSON.stringify({ ...body, updated: new Date().toISOString() }),
});

/** Finish a command another machine claimed. False when that machine finished it some other way meanwhile. */
async function claimFrom(sb, c, here) {
  const id = encodeURIComponent(c.id);
  const won = await patchCommand(sb, `id=eq.${id}&status=eq.running`, { status: 'done', detail: `taken over by ${here}` });
  if (won?.length) return true;
  return (await sb(`desk_commands?id=eq.${id}&select=status`))?.[0]?.status === 'done';
}

/**
 * Once the session is launched as `session`: mark each recovered command as carried there, which is what
 * `reportUncarried` reads, and check the words reached the transcript, which was `size` bytes before the
 * launch. Not awaited by the resume.
 */
export async function confirmCarried({ sb, carried, session, file, size, source = null, label, log = console, timeoutMs = SENT_CHECK_MS }) {
  if (!carried.length) return;
  log.warn(`[${label}] ${carried.length} message(s) accepted on ${machineName(source)} were missing from the mirrored conversation; sent again with the resume as ${session}: ${carried.map((c) => c.id).join(', ')}`);
  await Promise.all(carried.map(async (c) => {
    try { await patchCommand(sb, `id=eq.${encodeURIComponent(c.id)}`, { detail: `carried to ${session}` }); }
    catch (e) { log.error(`[${label}] marking ${c.id} as carried to ${session}: ${e.message}`); }
    if (!(await awaitSubmitted(file, size, c.prompt, timeoutMs))) {
      log.error(`[${label}] message ${c.msg} (${c.id}) was sent again to ${session} and is not in its conversation after ${Math.round(timeoutMs / 1000)}s`);
    }
  }));
}

/** The prompts in a machine's own transcript past byte `offset` (what its mirror reached), put there by the
 *  process that started at `startedAt`: read or still queued, slash commands and the hosts' markers left out. */
export function unmirroredPrompts(file, offset, startedAt = 0) {
  const size = fs.statSync(file).size;
  if (size <= offset) return [];
  const { said, queued } = promptsIn(readFrom(file, offset, size).split('\n'));
  return [...said, ...queued].filter((s) => s.text && s.at >= startedAt - SKEW_MS && !MARKER.test(s.text) && !s.text.startsWith('/'))
    .sort((a, b) => a.at - b.at)
    .filter((s, i, all) => all.findIndex((o) => o.text === s.text) === i);
}

/** Which of `prompts` no command shows as carried on: neither recovered there, nor sent on with a move. */
export function uncarried(prompts, commands, claudeId) {
  return prompts.filter((s) => !commands.some((c) => {
    const p = c.payload || {};
    return holds(needleOf(p.prompt) ? s : { ...s, joined: true }, keyOf(p))
      && (/^carried to /.test(c.detail || '') || (c.kind === 'resume_mirrored' && p.claude_session_id === claudeId));
  }));
}

/**
 * On a machine closing its copy of a session that moved while it was away. Read at once, before the copy
 * is closed; looked at a second time after `againMs`, because the machine taking over may still be
 * launching, and only what is unaccounted for then is reported.
 */
export async function reportUncarried({ sb, name, row, file, offset, startedAt, where, label, log = console, againMs = 45_000 }) {
  try {
    const prompts = unmirroredPrompts(file, offset, startedAt);
    if (!prompts.length) return;
    const since = new Date(prompts[0].at - DELIVERY_MAX_MS).toISOString();
    const left = async () => uncarried(prompts, await sb(`desk_commands?created=gte.${encodeURIComponent(since)}&kind=in.(${KINDS.join(',')})`
      + '&select=id,kind,detail,payload&order=created.desc&limit=1000') || [], row.claude_session_id);
    if (!(await left()).length) return;
    await new Promise((r) => setTimeout(r, againMs));
    for (const s of await left()) {
      log.error(`[${label}] a message sent to ${name} at ${new Date(s.at).toISOString()} never reached the conversation that carried on (moved to ${where}): `
        + `"${s.text.slice(0, 120)}" — it is only in ${file} on this machine`);
    }
  } catch (e) {
    log.error(`[${label}] could not check ${name} for messages lost when it moved to ${where}: ${e.message}`);
  }
}
