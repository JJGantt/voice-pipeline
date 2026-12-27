// Putting words into a session that is already running — shared by the Mac (a Terminal tab's tty) and
// the Pi (a tmux pane), which differ only in how the characters physically arrive.
//
// THREE THINGS BOTH MACHINES MUST AGREE ON, which is why they live here and not in either consumer:
//
// 1. WHAT MAY BE TYPED. Claude Code decides whether input is a paste by its shape, and a paste reaches
//    the model wrapped in <pasted_content> tags — framed as material to look at, not as what the user asked.
//    Measured on 2.1.284, typing through tmux: 790 characters arrive as a plain message and 810 arrive
//    wrapped; three lines arrive plain and four arrive wrapped. The same limits hold for bracketed paste
//    and for plain keystrokes. A wrapped message is still acted on as the user's: every long dictation the user
//    pastes at the keyboard arrives as a bare <pasted_content> block and is answered as a request. So a
//    message of any length is simply pasted; transcripts.js unwraps the tags for every surface.
//
//    There is no length cap on this path. A running Claude holds its tty in raw mode, and 20,000
//    characters over 200 lines arrived intact through Terminal's `do script`. The Mac's 1024-byte limit
//    is the CANONICAL-mode line limit, which only binds a line typed to a shell — the launch command,
//    which is why a session's first prompt still travels in a file (applescript.js `openFreshTab`).
//
// 2. WHETHER IT WAS SUBMITTED. Typing reports nothing: text can land in the composer and sit there
//    while the command that typed it reports success. The session's own transcript is the receipt — a
//    submitted prompt is written as a `user` record at once when the session is idle, and as a
//    `queue-operation` enqueue with its text at once when a turn is running (`awaitSubmitted`).
//
// 3. PICTURES. They arrive as object names in the hub's attachment bucket; a session reads a file, so
//    the machine that owns the session fetches them here and the prompt names the local paths.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';

// Pictures are fetched here, and messages sent before they were pasted were stashed here as files whose
// stubs transcripts.js still resolves. Not /tmp: periodic cleaning there would take them early.
export const PROMPT_DIR = path.join(os.homedir(), '.claude-desk-prompts');

/** What to paste into a session for `text`, with bracketed-paste markers and then one Enter. */
export function typeable(text) {
  return String(text).replace(/\x1b/g, '').trim();   // an escape could end a bracketed paste early
}

/**
 * Drop stashed messages and pictures older than the window below.
 *
 * NOT a day: the stub typed into a session names its file, and `unstash` in transcripts.js reads it back
 * so every surface shows the words instead of the stub. Sweeping it while the session is still on
 * screen turns the user's message back into the stub wherever it is drawn.
 */
export function sweepStashedPrompts(maxAgeMs = 30 * 86400000) {
  let names;
  try { names = fs.readdirSync(PROMPT_DIR); }
  catch (e) { if (e.code !== 'ENOENT') console.error('[handoff] reading %s to sweep it:', PROMPT_DIR, e.message); return; }
  for (const n of names) {
    const f = path.join(PROMPT_DIR, n);
    try { if (Date.now() - fs.statSync(f).mtimeMs > maxAgeMs) fs.unlinkSync(f); } catch { /* gone already */ }
  }
}

/** Pull an attached picture down beside the stashed prompts, and return its local path. */
async function fetchAttachment(name) {
  if (!/^[\w.-]+$/.test(String(name || ''))) throw new Error(`unusable attachment name: ${name}`);
  fs.mkdirSync(PROMPT_DIR, { recursive: true, mode: 0o700 });
  // The kiosk token in the X-Hub-Token header, never the URL (status-hub accepts it there).
  const r = await fetch(`${config.HUB_URL}/api/attachment?path=${encodeURIComponent(name)}`,
                        { headers: { 'X-Hub-Token': config.HUB_TOKEN } });
  if (!r.ok) throw new Error(`attachment ${name}: ${r.status}`);
  const file = path.join(PROMPT_DIR, name);
  fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()), { mode: 0o600 });
  return file;
}

/**
 * `prompt` with a line naming the pictures in a command's payload, fetched to this machine.
 *
 * A picture with no words is a whole message, so the line is what tells the session to look. It goes
 * on the SAME line as the words rather than above them: a blank line between the two is two more lines
 * toward the limit above, and pushed a short spoken follow-up with a picture into a file handoff.
 * A picture that fails to download is logged and left out; the words still go.
 */
export async function withAttachments(prompt, payload) {
  const names = Array.isArray(payload?.attachments) ? payload.attachments : [];
  const words = String(prompt || '').trim();
  if (!names.length) return words;
  const paths = [];
  for (const n of names) {
    try { paths.push(await fetchAttachment(n)); }
    catch (e) { console.error('[handoff] attachment:', e.message); }
  }
  if (!paths.length) return words;
  const note = `[Jared attached ${paths.length === 1 ? 'a picture' : paths.length + ' pictures'}: `
    + `${paths.join(', ')} — read ${paths.length === 1 ? 'it' : 'them'} now.]`;
  return words ? `${note} ${words}` : note;
}

/** Bytes in a transcript right now — where to start looking for what is typed next. 0 if not yet written. */
export function transcriptSize(transcriptPath) {
  try { return fs.statSync(transcriptPath).size; }
  catch (e) { if (e.code !== 'ENOENT') console.warn('[handoff] stat of %s:', transcriptPath, e.message); return 0; }
}

/**
 * Resolve once the transcript file exists, or after `timeoutMs`; true if it exists.
 *
 * A session launched with its prompt on the command line writes its record at process start, seconds
 * before its input box takes keys; text typed in that window is dropped without trace. The transcript
 * appears as the launch prompt is taken, so its existence is the sign that typing will land. A session
 * launched with no prompt writes none until it gets input, which is why this is bounded.
 */
export function awaitTranscript(transcriptPath, timeoutMs = 30000) {
  const exists = () => fs.existsSync(transcriptPath);
  if (exists()) return Promise.resolve(true);
  return new Promise((resolve) => {
    let watcher = null;
    const done = () => { clearTimeout(timer); try { watcher?.close(); } catch {} resolve(exists()); };
    const timer = setTimeout(done, timeoutMs);
    const base = path.basename(transcriptPath);
    try {
      watcher = fs.watch(path.dirname(transcriptPath), (_ev, f) => { if ((!f || f === base) && exists()) done(); });
    } catch (e) {
      // No directory yet: the timeout's own check is all there is.
      if (e.code !== 'ENOENT') console.warn('[handoff] watching for %s:', transcriptPath, e.message);
    }
  });
}

/**
 * Sessions this process launched with a prompt a moment ago: id -> { text, from, at }. `from` is the size
 * of the transcript before the launch, so on a resume only the new prompt counts.
 */
const launched = new Map();
const LAUNCHED_KEEP_MS = 5 * 60 * 1000;

/** Record that session `id` is being launched with `prompt`. Call it BEFORE the launch. */
export function noteLaunch(id, prompt, transcriptPath = null) {
  const now = Date.now();
  for (const [k, v] of launched) if (now - v.at > LAUNCHED_KEEP_MS) launched.delete(k);
  const text = String(prompt || '').trim();
  // A slash command is not recorded as the words typed, so there is nothing to wait for.
  if (!text || text.startsWith('/')) { launched.delete(id); return; }
  launched.set(id, { text, from: transcriptPath ? transcriptSize(transcriptPath) : 0, at: now });
}

/**
 * Before typing into session `id`: resolve once the prompt it was launched with is in its transcript, or
 * after `timeoutMs`; false only on the timeout. At once for a session not launched here lately.
 *
 * Claude Code writes its session record before its input box takes keys, and what is typed in between is
 * dropped with nothing left in the composer (measured: a paste right after the record is lost, one made
 * once the launch prompt is recorded lands). The transcript EXISTING says this only for a fresh session;
 * a resumed one has its transcript from before, so the launch prompt itself is the sign.
 */
export async function awaitLaunched(id, transcriptPath, timeoutMs = 30000) {
  const l = launched.get(id);
  if (!l || Date.now() - l.at > LAUNCHED_KEEP_MS) return true;
  const ok = await awaitSubmitted(transcriptPath, l.from, l.text, timeoutMs);
  if (launched.get(id) === l) launched.delete(id);
  if (!ok) console.warn(`[handoff] ${id} has not taken its launch prompt after ${Math.round(timeoutMs / 1000)}s; typing into it anyway`);
  return ok;
}

/**
 * Whether `expect` was written to the transcript after byte `from`, waiting up to `timeoutMs` for it.
 *
 * Woken by the file changing, not by a clock: the directory is watched (the file itself may not exist
 * yet on a session that has never had a turn), and the timeout only bounds how long a message that never
 * submits is waited for. It compares JSON-encoded text because that is how the record stores it.
 */
/**
 * How long the Mac's `deliver` waits for the transcript to take a typed follow-up. Claude Code writes the
 * record within a second normally, but on a Mac starved of disk and swap it has come 8.5-10.6 s after the
 * keys, and a delivered message reported as refused shows the phone a 409 and invites a resend. Under the
 * hub's and data-layer's 20 s CONFIRM_MS, so a slow verdict is still a verdict and not a failover.
 */
export const DELIVER_CONFIRM_MS = 15000;

// A message queued behind a running turn is normally recorded with its text. One submitted in the first
// moments of a session has been recorded as an enqueue with no text at all (Claude Code 2.1.356), and its
// words reach the transcript only when the turn ends. Everything else that queues (a finished background
// task) carries its text, so a text-free enqueue right after the keys is the message just typed.
const queuedWithoutText = (chunk) => chunk.split('\n').some((l) => {
  if (!l.includes('"queue-operation"')) return false;
  try { const d = JSON.parse(l); return d.type === 'queue-operation' && d.operation === 'enqueue' && d.content == null; }
  catch { return false; }   // a line still being written: the next change reads it whole
});

// Whether a record written after the keys holds the message. Not one the session wrote itself: a short
// follow-up ("yes", "continue") typed while a turn runs is otherwise confirmed by the model's own next
// sentence, or a tool's output, while the words still sit unsent in the composer.
const carries = (chunk, needle) => chunk.split('\n').some((l) => {
  if (!l.includes(needle)) return false;
  let d;
  try { d = JSON.parse(l); } catch { return false; }   // a line still being written: the next change reads it whole
  if (d.type === 'assistant') return false;
  const c = d.type === 'user' ? d.message?.content : null;
  if (Array.isArray(c)) return c.some((b) => b?.type !== 'tool_result' && JSON.stringify(b).includes(needle));
  return true;
});

/** `queued`: a text-free enqueue counts as the receipt too. For a message just typed, nothing else. */
export function awaitSubmitted(transcriptPath, from, expect, timeoutMs = 8000, { queued = false } = {}) {
  const firstLine = String(expect).trim().split(/\r\n|\r|\n/)[0].slice(0, 60);
  const needle = JSON.stringify(firstLine).slice(1, -1);
  const seen = () => {
    try {
      const size = fs.statSync(transcriptPath).size;
      if (size <= from) return false;
      const fd = fs.openSync(transcriptPath, 'r');
      try {
        const buf = Buffer.alloc(size - from);
        fs.readSync(fd, buf, 0, buf.length, from);
        const chunk = buf.toString('utf8');
        return carries(chunk, needle) || (queued && queuedWithoutText(chunk));
      } finally { fs.closeSync(fd); }
    } catch (e) {
      if (e.code !== 'ENOENT') console.warn('[handoff] reading %s for the submitted prompt:', transcriptPath, e.message);
      return false;
    }
  };
  if (seen()) return Promise.resolve(true);
  return new Promise((resolve) => {
    let watcher = null;
    const done = (ok) => { clearTimeout(timer); try { watcher?.close(); } catch {} resolve(ok); };
    const timer = setTimeout(() => done(seen()), timeoutMs);
    const base = path.basename(transcriptPath);
    try {
      watcher = fs.watch(path.dirname(transcriptPath), (_ev, f) => {
        if ((!f || f === base) && seen()) done(true);
      });
    } catch (e) {
      // No directory yet: the timeout's own check is all there is.
      if (e.code !== 'ENOENT') console.warn('[handoff] watching %s:', transcriptPath, e.message);
    }
  });
}
