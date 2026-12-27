// AppleScript / lsof glue for finding and manipulating Terminal.app desk tabs.
//
// Three behaviors the orchestrator drives:
//   1. closeTabForTty(tty): close the single Terminal tab bound to a tty.
//   2. reopenDeskTab(cwd, id): re-open a desk tab and `claude --resume <id>`
//      "right where it was" — Cmd-T into the front window if Terminal already
//      has one, otherwise launch Terminal and run there.
//   3. openFreshTab(cwd, name): the same tab-opening, but starting a NEW
//      remote-controlled session — what the hub's repo picker fires.
//      A session launched in the background runs headless in tmux (tmux.js);
//      one launched to be shown runs straight in a Terminal window, no tmux.
//      The tty-addressed calls here route a tmux pane's tty there.
//
// Read-only helpers (enumerateTtys, ttyForSession) are SAFE to call anytime.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';
import { findSessionFile } from './sessions.js';
import { typeable } from './handoff.js';
import { claudeBinFor, claudeBinForSession } from './incident.js';
import { sessionModel } from './route.js';
import { tmuxNameForTty, runInTmux, sendToTmux, closeTmux, killTmux, keysTmux, screenTmux } from './tmux.js';

// Every loop over Terminal's windows reads each window's tabs through this, inside the loop over `w`,
// and then walks `ts`. Terminal can list a window that no longer answers (class `item`, no properties,
// no tabs): reading `tabs of` it fails with -10000 "AppleEvent handler failed", and without the `try`
// that one dead entry fails the whole script, so no tab in any window can be found, typed into or
// closed. Such a window has no tabs to find, so it is read as having none.
const TABS_OF_W = `try
           set ts to tabs of w
         on error
           set ts to {}
         end try`;

const execFileP = promisify(execFile);

function osascript(script) {
  return execFileP('osascript', ['-e', script]).then((r) => r.stdout.trim());
}

// ---- READ-ONLY ------------------------------------------------------------

// Resolve the controlling tty (e.g. /dev/ttys008) of the process currently
// holding <id>.jsonl open. Returns null if no live holder is found.
//
// Note: Claude Code appends-and-closes its transcript, so a holder may not
// always exist at the instant we look. Callers must treat null as "no live
// desk tab found -> skip closing" (the documented safe fallback).
async function ttyOf(pid) {
  try {
    const { stdout } = await execFileP('ps', ['-o', 'tty=', '-p', pid]);
    const t = stdout.trim();
    return t && t !== '??' && t !== '?' ? `/dev/${t}` : null;
  } catch { return null; }
}
async function cwdOf(pid) {
  try {
    const { stdout } = await execFileP('lsof', ['-a', '-p', pid, '-d', 'cwd', '-Fn']);
    const line = stdout.split('\n').find((l) => l.startsWith('n'));
    return line ? line.slice(1) : null;
  } catch { return null; }
}

export async function ttyForSession(id, cwd) {
  // 1) Definitive but rare: a process actually holding <id>.jsonl open. Claude appends-and-closes
  //    the transcript, so this usually finds nothing — hence the fallbacks below.
  const file = findSessionFile(id);
  if (file) {
    try {
      const { stdout } = await execFileP('lsof', ['-t', '--', file]);
      for (const pid of stdout.split('\n').map((s) => s.trim()).filter(Boolean)) {
        const t = await ttyOf(pid); if (t) return t;
      }
    } catch { /* no live holder */ }
  }
  // 2) Find the live `claude` desk process for this session. argv match (a tab started via
  //    `claude --resume <id>`) is definitive; otherwise match the session's cwd. Headless claude
  //    (the worker's `claude -p`, our own pty) has no controlling tty, so it's filtered out.
  let pids = [];
  try {
    const { stdout } = await execFileP('pgrep', ['-f', 'claude']);
    pids = stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  } catch (e) {
    // pgrep exits 1 when nothing matches; anything else is pgrep itself failing.
    if (e.code !== 1) console.error('[applescript] pgrep for claude processes failed:', e.message);
    return null;
  }
  const cwdMatches = [];
  for (const pid of pids) {
    const t = await ttyOf(pid);
    if (!t) continue; // no Terminal tab
    try {
      const { stdout: args } = await execFileP('ps', ['-p', pid, '-o', 'args=']);
      if (args.includes(id)) return t; // resumed with this id → definitive
    } catch { /* */ }
    if (cwd) { const c = await cwdOf(pid); if (c && c === cwd) cwdMatches.push(t); }
  }
  // Trust a cwd match only when unambiguous (exactly one claude in that directory).
  return cwdMatches.length === 1 ? cwdMatches[0] : null;
}

// Enumerate the ttys of every open Terminal tab. Returns [] if Terminal isn't
// running. SAFE — does not touch any tab.
export async function enumerateTtys() {
  const running = await osascript(
    'tell application "System Events" to (exists process "Terminal")'
  );
  if (running !== 'true') return [];
  const out = await osascript(
    `tell application "Terminal"
       set ttys to ""
       repeat with w in windows
         ${TABS_OF_W}
         repeat with t in ts
           set ttys to ttys & (tty of t) & linefeed
         end repeat
       end repeat
       return ttys
     end tell`
  );
  return out.split('\n').map((s) => s.trim()).filter(Boolean);
}

// ---- MUTATING (do NOT run against the dev session while testing) ----------

// End the Claude session in the tab whose tty matches `tty`. No-op if not found.
//
// A Terminal TAB does not understand `close` — AppleScript answers -1708 — so the old version of
// this never closed anything and reported failure into whatever asked. What works is the same
// sequence the Pi uses on tmux: ask Claude Code to exit, then terminate the process if it ignores
// that. The shell is left alive in its tab, exactly as tmux leaves a husk; ending the SESSION is
// what matters, because a transcript being resumed elsewhere must have exactly one writer.
//
// The window is closed only when that tab is the last one in it: closing a window with other tabs
// takes unrelated sessions down with it.
// The agent's process on a tty: `claude`, or a Codex session's native `codex`.
// Throws when the process list cannot be read (ps past its timeout on an overloaded Mac): answered as
// "nothing running", a close would be skipped and its caller would still mark the session closed, or
// hand its conversation to another machine with the process alive here.
async function claudePidOnTty(tty) {
  let stdout;
  try {
    ({ stdout } = await execFileP('ps', ['-t', tty.replace('/dev/', ''), '-o', 'pid=,comm='], { timeout: 10000 }));
  } catch (e) {
    // ps exits 1 with nothing printed when the tty has no processes at all.
    if (e.code === 1 && !e.killed && !String(e.stdout || '').trim()) return null;
    throw new Error(`could not list the processes on ${tty}: ${e.message}`);
  }
  const hit = stdout.split('\n').map((l) => l.trim().split(/\s+/))
    .find(([, comm]) => comm && ['claude', 'codex'].includes(comm.split('/').pop()));
  return hit ? Number(hit[0]) : null;
}

export async function closeTabForTty(tty) {
  if (!tty) return false;
  const headless = await tmuxNameForTty(tty);
  if (headless) {
    if (!(await claudePidOnTty(tty))) { await killTmux(headless); return false; }
    await closeTmux(headless, tty, claudePidOnTty);
    return true;
  }
  const running = await osascript(
    'tell application "System Events" to (exists process "Terminal")'
  );
  if (running !== 'true') return false;
  if (!(await claudePidOnTty(tty))) return false;   // nothing running there

  // `/exit` is Claude Code's own way out (and Codex's): it flushes the transcript and leaves the repo
  // alone. A signal would do neither, which is why it is only the fallback.
  await osascript(
    `tell application "Terminal"
       repeat with w in windows
         ${TABS_OF_W}
         repeat with t in ts
           if (tty of t) is "${tty}" then do script "/exit" in t
         end repeat
       end repeat
     end tell`
  ).catch((e) => console.warn('[applescript] /exit into %s failed, falling back to SIGTERM:', tty, e.message));
  await new Promise((r) => setTimeout(r, 3000));

  const pid = await claudePidOnTty(tty);
  if (pid) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
    await new Promise((r) => setTimeout(r, 1500));
  }
  // Only when nothing else is in that window.
  await osascript(
    `tell application "Terminal"
       repeat with w in windows
         ${TABS_OF_W}
         if (count of ts) is 1 and (tty of item 1 of ts) is "${tty}" then close w
       end repeat
     end tell`
  ).catch((e) => console.error('[applescript] closing the window of %s failed:', tty, e.message));
  return true;
}

/**
 * Close the window left behind by a dispatched session that has exited — only when nothing at all is
 * running on its tty any more (the launch command's `exit 0` ended the shell) and it is the window's
 * only tab. A tty is reused by the next tab opened, so a live process there means the tty is someone
 * else's now, and that window is left alone.
 */
export async function closeHuskForTty(tty) {
  if (!tty) return false;
  // A headless session's tmux session ends with its command, so there is normally no husk; one still
  // there with nothing on its tty is cleared all the same.
  const headless = await tmuxNameForTty(tty);
  if (headless) {
    if (await claudePidOnTty(tty)) return false;
    await killTmux(headless);
    return true;
  }
  try {
    const { stdout } = await execFileP('ps', ['-t', tty.replace('/dev/', ''), '-o', 'pid='], { timeout: 10000 });
    if (stdout.trim()) return false;
  } catch (e) {
    // ps exits 1 when the tty has no processes, which is the case being looked for.
    if (String(e.stdout || '').trim()) return false;
    if (e.code !== 1) console.error('[applescript] ps on %s failed:', tty, e.message);
  }
  const out = await osascript(
    `tell application "Terminal"
       repeat with w in windows
         ${TABS_OF_W}
         if (count of ts) is 1 and (tty of item 1 of ts) is "${tty}" then
           close w
           return "closed"
         end if
       end repeat
       return ""
     end tell`
  ).catch((e) => { console.error('[applescript] closing the husk window of %s failed:', tty, e.message); return ''; });
  return out === 'closed';
}

/**
 * Type text into an already-running session, addressed by the tty of its tab.
 *
 * The tty is the only stable handle a Terminal tab has: tab indexes shift as tabs open and close, and
 * "front window" is whatever the user last clicked — which is exactly the mistake to avoid, since a
 * dictated follow-up landing in the wrong terminal is worse than one that fails.
 *
 * What gets typed is `typeable` (handoff.js), shared with the Pi. A running session's tty is raw, so no
 * length limit applies here. Whether it then SUBMITTED is the caller's to confirm, from the transcript.
 *
 * The alternatives for a long message all fail on this end. `do script` always appends a return, so
 * chunking submits each piece as a separate message. System Events can type without one, but needs
 * Accessibility permission a launchd daemon does not have. And `claude --resume <id> "$(cat file)"` in a
 * fresh tab — the trick the LAUNCH path uses, since that goes through a shell — forks a live session:
 * resume starts a second process replaying the same transcript, so the conversation becomes two copies
 * with one id and a message typed into one is invisible in the other.
 */
// `do script` writes the text and its return into the tty in ONE chunk, and Claude Code reads a long
// chunk as a paste: the return lands inside it and the message sits in the composer unsent. Measured
// against an idle session: 8 characters submit, 105 do not. Bracketed-paste markers say exactly where
// the text ends, so the return after them is a keypress whatever the length. (The Pi pastes through
// tmux's own bracketed paste for the same reason.)
const ESC = 'character id 27';

export async function sendToTty(tty, text) {
  const line = typeable(text);
  const headless = await tmuxNameForTty(tty);
  if (headless) { await sendToTmux(headless, line); return line; }
  // An AppleScript string literal cannot hold a raw line break, so each is written as `linefeed` joined
  // into the string; inside the bracketed paste it lands in the composer as a line break, not a submit.
  const escaped = line.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\r\n|\r|\n/g, '" & linefeed & "');
  await osascript(`tell application "Terminal"
      set found to false
      repeat with w in windows
        ${TABS_OF_W}
        repeat with t in ts
          if tty of t is "${tty}" then
            do script (${ESC}) & "[200~${escaped}" & (${ESC}) & "[201~" in t
            set found to true
          end if
        end repeat
      end repeat
      if not found then error "no tab with tty ${tty}"
    end tell
    return "sent"`);
  return line;
}

/**
 * Interrupt the turn in a session: Ctrl-C, for the reason in interrupt.js (`do script` appends a return,
 * and ESC plus a return is read as Alt-Return). Also what clears a composer that holds text. A tmux pane
 * takes the real Esc key instead.
 */
export async function interruptTty(tty, { clear = false } = {}) {
  const headless = await tmuxNameForTty(tty);
  if (headless) { await keysTmux(headless, clear ? 'C-c' : 'Escape'); return; }
  await osascript(`tell application "Terminal"
      repeat with w in windows
        ${TABS_OF_W}
        repeat with t in ts
          if tty of t is "${tty}" then
            do script (character id 3) in t
            return "sent"
          end if
        end repeat
      end repeat
      error "no tab with tty ${tty}"
    end tell`);
}

/** What the session's terminal shows, as plain text. */
export async function screenOfTty(tty) {
  const headless = await tmuxNameForTty(tty);
  if (headless) return screenTmux(headless);
  return osascript(`tell application "Terminal"
      repeat with w in windows
        ${TABS_OF_W}
        repeat with t in ts
          if tty of t is "${tty}" then return contents of t
        end repeat
      end repeat
      error "no tab with tty ${tty}"
    end tell`);
}

// Whether the console session's screen is locked: IOConsoleUsers carries CGSSessionScreenIsLocked
// only while it is. null when ioreg cannot be read.
async function screenLocked() {
  try {
    const { stdout } = await execFileP('/usr/sbin/ioreg', ['-n', 'Root', '-d1', '-a'], { timeout: 5000 });
    return /<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(stdout);
  } catch (e) {
    console.warn('[applescript] could not read the screen lock state (%s)', e.message.trim().split('\n').pop());
    return null;
  }
}

// Run a shell command in a new Terminal tab, falling back to a new window.
//
// Terminal.app has no scriptable "new tab" — the only way is a Cmd-T keystroke through System
// Events, which needs ACCESSIBILITY permission. The interactive shell inherits Terminal.app's
// grant, but this daemon is spawned by launchd and has none, so from here the keystroke fails with
// "osascript is not allowed to send keystrokes (1002)". A plain `do script` with no `in` clause
// needs only Automation permission, which the daemon does have — but it opens a new WINDOW, every
// time: `AppleWindowTabbingMode always` (set for com.apple.Terminal on this Mac) governs windows a
// person opens, not ones AppleScript creates. So until the keystroke has a process with the
// Accessibility grant to send it, every dispatched session is its own window (the out log's
// `newwindow` / `tab failed` lines).
//
// So: try the tab, and on any failure fall back to the plain `do script`. Either way the caller
// gets a live shell running the command.
async function runInNewTerminal(shellCmd) {
  // AppleScript string-escape: backslash + quote.
  const escaped = shellCmd.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  // The tty comes back with the result so the session can be addressed later for follow-ups.
  const newWindow = () => osascript(`tell application "Terminal"
      activate
      set t to do script "${escaped}"
      return tty of t
    end tell`).then((tty) => `newwindow\t${String(tty).trim()}`);

  // Nothing to make a tab in — one call, one window.
  const running = await osascript('tell application "System Events" to (exists process "Terminal")')
    .catch((e) => { console.warn('[applescript] could not ask whether Terminal is running, opening a window:', e.message); return 'false'; });
  if (running !== 'true') return newWindow();
  const windows = await osascript('tell application "Terminal" to count windows').catch((e) => { console.warn('[applescript] could not count Terminal windows, opening a window:', e.message); return '0'; });
  if (parseInt(windows, 10) === 0) return newWindow();
  // A locked screen drops synthetic keystrokes while Terminal still reports itself frontmost, so
  // Cmd-T makes no tab and the checks below fail. The window path works locked, so go straight to it.
  const locked = await screenLocked();
  if (locked) {
    console.log('[applescript] screen locked — opening a window, Cmd-T cannot reach Terminal');
    return newWindow();
  }

  // The keystroke is blind: it goes to whatever app is frontmost, and `do script … in front window`
  // runs in whatever tab is selected there. So a Cmd-T sent before Terminal is in front (activating
  // into a full-screen Space is slow) opens a tab in some other app, and the launch line is then typed
  // into the session already in Terminal's front tab — where it sits as an unsent paste until someone
  // presses Enter there. Hence three checks, each falling back to the window path: Terminal is
  // frontmost before the keystroke, the selected tab afterwards has a tty that NO tab had before it,
  // and that tab is idle (a fresh shell; anything running makes it `busy`). A tab Cmd-T has just made
  // reports its tty as `missing value` for a moment, so the wait reads that as not ready yet: coercing
  // it to text throws. Comparing only against the previously selected tab is not enough: when the front window changes instead of a tab opening, the
  // other window's tab passes, and `busy` is false for a tab running tmux or screen (Terminal's
  // close-without-asking list), so the launch line lands in a Claude session's input inside tmux.
  try {
    const tty = await osascript(`tell application "Terminal" to activate
      repeat 30 times
        tell application "System Events" to if frontmost of process "Terminal" then exit repeat
        delay 0.1
      end repeat
      tell application "System Events" to if not (frontmost of process "Terminal") then error "Terminal never came to the front"
      set was to {}
      tell application "Terminal" to repeat with w in windows
        ${TABS_OF_W}
        repeat with x in ts
          set y to tty of x
          if y is not missing value then set end of was to y as text
        end repeat
      end repeat
      tell application "System Events" to keystroke "t" using command down
      tell application "Terminal"
        repeat 20 times
          set t to selected tab of front window
          set y to tty of t
          if y is not missing value then
            if was does not contain (y as text) and not (busy of t) then exit repeat
          end if
          delay 0.1
        end repeat
        set y to tty of t
        if y is missing value then error "the new tab never got a tty"
        if was contains (y as text) then error "Cmd-T made no new tab"
        if busy of t then error "the new tab is running something"
        set t to do script "${escaped}" in t
        return tty of t
      end tell`);
    return `newtab\t${String(tty).trim()}`;
  } catch (e) {
    console.warn('[applescript] tab failed (%s) — opening a window instead', e.message.trim().split('\n').pop(),
      `(screen locked: ${locked === null ? 'unknown' : locked})`);
    return newWindow();
  }
}

// A launch is "done" the moment its command has been typed, which says nothing about whether anything
// started: a launch line typed into a live session's input sat there unsent for 26 minutes while the
// command reported success. So, once per launch, LAUNCH_CHECK_MS later, the tty it was typed into must
// be running a process whose command line carries `marker` — something unique to this launch where
// there is one — and an error goes to the ops responder when it is not.
// A session that does its work and exits inside that window (an incident run that only escalates) is
// gone by the time `ps` looks, so a sighting of it on the tty after the launch also counts as started
// (commands.js, through noteStarted: a fresh launch's bind, a resume's first turn start or end).
const LAUNCH_CHECK_MS = 30_000;
const startedOn = new Map(); // tty -> when a session launched there was seen running
export function noteStarted(tty) { if (tty) startedOn.set(tty, Date.now()); }
function checkLaunch(raw, marker, what) {
  const tty = String(raw).split('\t')[1] || '';
  if (!tty) {
    console.error(`[launch] ${what}: Terminal reported no tty, so whether it started cannot be checked`);
    return raw;
  }
  const launchedAt = Date.now();
  setTimeout(() => {
    const seen = startedOn.get(tty);
    startedOn.delete(tty);
    // `ps -t` exits 1 when nothing is on the tty at all, which is the same answer as no match.
    execFile('ps', ['-t', tty.replace(/^\/dev\//, ''), '-o', 'command='], (_err, out) => {
      if (String(out || '').includes(marker)) return;
      if (seen >= launchedAt) return console.log(`[launch] ${what} started on ${tty} and has already exited`);
      console.error(`[launch] ${what} did not start: ${LAUNCH_CHECK_MS / 1000}s after its command was typed into ${tty}, nothing there is running ${marker}`);
    });
  }, LAUNCH_CHECK_MS).unref();
  return raw;
}

// Re-open a desk tab and resume the session "right where it was".
export async function reopenDeskTab(cwd, id) {
  const bin = await claudeBinForSession(id);
  const raw = await runInNewTerminal(`cd ${shQuote(cwd)}; ${shQuote(bin)} --model ${shQuote(config.DESK_MODEL)} --resume ${shQuote(id)}`);
  return checkLaunch(raw, id, `resume of ${id}`);
}

// Start a FRESH session in `cwd` with Remote Control on, named after the repo (plus a unique
// suffix) so it's identifiable in the Claude app's session list. This is what the hub's repo picker fires: the Mac opens a
// terminal, the session registers itself for remote control, and the phone picks it up from there.
//
// THE PROMPT GOES THROUGH A FILE, NOT THE TYPED LINE. `do script` writes the command into the tab's
// tty, and a tty accepts 1024 bytes of input and silently discards the rest — so a dictated prompt
// longer than that was cut off mid-word, leaving the shell holding an unterminated quote and the
// session never starting. Measured exactly: a 2500-character prompt reached the terminal as 1024
// characters. The command line now stays short whatever the prompt is, and the shell reads the text
// itself, where no such limit applies. (This is the same reason pi-desk hands tmux a file path.)
const DISPATCHED = fs.readFileSync(new URL('../dispatched-session.txt', import.meta.url), 'utf8').trim();

// `label` is the session's dispatch label: an incident session starts through incident.js's launcher.
// `show` runs it in a Terminal window on the screen; without it, headless in tmux and nothing appears.
export async function openFreshTab(cwd, name, prompt, sessionId = null, resumeId = null, note = null, label = null, show = false, model = null) {
  const bin = claudeBinFor(label);
  // The Remote Control name is an IDENTITY in the Claude app, so it has to be unique per SESSION,
  // not per repo. Named after the repo alone, two sessions on status-hub both register as
  // "status-hub" and the app lists two entries claiming to be the same session. Bare
  // `--remote-control` already auto-generates a unique name, so only the named path needs a suffix.
  const rcName = name ? `${name}-${Date.now().toString(36)}` : '';
  const rc = rcName ? ` --remote-control ${shQuote(rcName)}` : ' --remote-control';
  // A fresh session with a prompt is a dispatch, and has to know it IS the session the request was
  // for: "start a session in X and have it..." left in the words otherwise reads as an order to dispatch
  // it again. The note rides on that first message, so it speaks about that request alone; a system
  // prompt holds for every turn and reads as a ban on any session he asks for later. transcripts.js
  // cuts it from every surface. pi-desk's launchers append the same file.
  const firstMessage = prompt && !resumeId ? `${prompt}\n\n${DISPATCHED}` : prompt;
  const pf = firstMessage ? promptFile(firstMessage) : null;
  const first = pf ? ` "$(cat ${shQuote(pf)}; rm -f ${shQuote(pf)})"` : '';
  // The session's own id, exported for the command so the data MCP — a child of claude, which
  // inherits this environment — can attribute a published report to the session that wrote it.
  const env = sessionId ? `HUB_SESSION_ID=${shQuote(sessionId)} ` : '';
  // Resuming a transcript that was mirrored from the other machine: same flags as a fresh session,
  // so a handed-over session is reachable and identifiable exactly like any other.
  const resume = resumeId ? ` --resume ${shQuote(resumeId)}` : '';
  // The session's own model when it was started on one (a dispatch's `model`, kept on its row through every
  // resume and move), else the default.
  const modelFlag = ` --model ${shQuote(sessionModel(model) || config.DESK_MODEL)}`;
  // `note` is anything the session must know before its first turn — a session moved here from the Pi
  // mid-turn is told why and what was cut off (commands.js resume_mirrored).
  const sys = note ? ` --append-system-prompt ${shQuote(note)}` : '';
  // The tmux session ends when claude does, and a Terminal window's shell exits after it, so nothing is
  // left behind however the session ends.
  const cmd = `cd ${shQuote(cwd)}; ${env}${shQuote(bin)}${modelFlag}${resume}${rc}${sys}${first}`;
  const raw = await launch(sessionId, cmd, show);
  // The Remote Control name is unique to this launch; without one, the resumed id; failing both, claude.
  return checkLaunch(raw, rcName || resumeId || bin, `session ${sessionId || rcName || cwd}`);
}

/**
 * Run a session's launch line: in a Terminal window of its own when `show`, else headless in tmux.
 * A Terminal tab takes the line through its tty, which keeps only 1024 bytes of input, and a launch
 * line with a system prompt passes that (moved-session.txt alone does), so the window's shell reads it
 * from a file instead, as a prompt is read (promptFile).
 */
function launch(sessionId, cmd, show) {
  if (!show) return runInTmux(sessionId || `desk-${Date.now().toString(36)}`, cmd);
  const f = promptFile(cmd);
  return runInNewTerminal(`eval "$(cat ${shQuote(f)}; rm -f ${shQuote(f)})"; exit 0`);
}

/** Bring the Terminal tab on `tty` to the front. Throws when no tab has that tty. */
export async function focusTty(tty) {
  const out = await osascript(`tell application "Terminal"
      repeat with w in windows
        ${TABS_OF_W}
        repeat with t in ts
          if tty of t is "${tty}" then
            set selected of t to true
            set index of w to 1
            activate
            return "ok"
          end if
        end repeat
      end repeat
      return ""
    end tell`);
  if (out !== 'ok') throw new Error(`no Terminal tab with tty ${tty}`);
  return 'brought to the front';
}

/**
 * Close a Terminal window that holds nothing but an idle shell: what a session working the screen
 * (data-layer drive_screen) leaves when it opens Terminal. Left open when anything else runs on the tty,
 * so a wrong tty closes nothing. Answers what it did.
 */
const SHELLS = ['login', '-zsh', 'zsh', '-bash', 'bash'];

/** The pids of everything on `tty` but its login and shell. */
export async function programsOn(tty) {
  if (!/^\/dev\/ttys\d+$/.test(String(tty || ''))) throw new Error(`not a tty: ${tty}`);
  let out = '';
  try { out = (await execFileP('ps', ['-t', tty.replace('/dev/', ''), '-o', 'pid=,comm='], { timeout: 10000 })).stdout; }
  catch (e) { out = String(e.stdout || ''); }
  return out.split('\n').map((l) => l.trim().match(/^(\d+)\s+(.+)$/)).filter(Boolean)
    .filter((m) => !SHELLS.includes(m[2].split('/').pop())).map((m) => Number(m[1]));
}

export async function closeShellWindow(tty) {
  if (!/^\/dev\/ttys\d+$/.test(String(tty || ''))) throw new Error(`not a tty: ${tty}`);
  let comms = '';
  try { comms = (await execFileP('ps', ['-t', tty.replace('/dev/', ''), '-o', 'comm='], { timeout: 10000 })).stdout; }
  catch (e) { comms = String(e.stdout || ''); }
  const other = [...new Set(comms.split('\n').map((c) => c.trim().split('/').pop()).filter(Boolean)
    .filter((c) => !SHELLS.includes(c)))];
  if (other.length) return `left open: ${tty} is running ${other.join(', ')}`;
  const out = await osascript(
    `tell application "Terminal"
       repeat with w in windows
         ${TABS_OF_W}
         if (count of ts) is 1 and (tty of item 1 of ts) is "${tty}" then
           if busy of item 1 of ts then return "busy"
           close w
           return "closed"
         end if
       end repeat
       return ""
     end tell`);
  return { busy: `left open: ${tty} is busy`, closed: `closed the window on ${tty}` }[out] || `no window on ${tty}`;
}

// A Codex session is started by the same launcher the Pi uses (pi-desk/launch-codex.sh): the flags that
// make an unattended Codex session work are one list, kept there. It reads and deletes the prompt file.
const CODEX_LAUNCHER = new URL('../../pi-desk/launch-codex.sh', import.meta.url).pathname;

/** openFreshTab for a Codex session: `codex` in `cwd`, or `codex resume <id>`. */
export async function openCodexTab(cwd, name, prompt, sessionId, resumeId = null, show = false) {
  const pf = prompt ? promptFile(prompt) : '';
  const raw = await launch(sessionId,
    `cd ${shQuote(cwd)}; DESK_MACHINE=mac ${shQuote(CODEX_LAUNCHER)} ${shQuote(cwd)} `
    + `${shQuote(name || 'root')} ${shQuote(pf)} ${shQuote(resumeId || '')} ${shQuote(sessionId || '')}`, show);
  return checkLaunch(raw, 'codex', `Codex session ${sessionId || cwd}`);
}

/**
 * Park a prompt on disk for the launch command to read.
 *
 * Deleted by the launcher itself the moment it has been read (`rm` runs inside the same command
 * substitution as the `cat`), so dictated speech does not sit in /tmp for the life of the session.
 * 0600 for the same reason.
 */
function promptFile(text) {
  const f = path.join(os.tmpdir(), `desk-prompt-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6)}.txt`);
  fs.writeFileSync(f, String(text), { mode: 0o600 });
  return f;
}

// ---- util -----------------------------------------------------------------

// Minimal POSIX single-quote escaping for embedding a value in a shell cmd.
export function shQuote(s) {
  return `'${String(s).replace(/'/g, `'\\''`)}'`;
}
