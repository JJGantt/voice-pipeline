// What a moved session is told when it lands: the label that restarts its turn, and the system note
// saying why it moved. Shared by the Mac (commands.js) and pi-desk (the Pi and Fly), so every
// destination tells it the same thing and names the machines it actually moved between.
import fs from 'node:fs';
import os from 'node:os';

const NAMES = { mac: 'the Mac', pi: 'the Pi', fly: 'Fly' };
const LONG = { mac: 'the Mac', pi: 'the Raspberry Pi', fly: 'the Fly session machine' };

/** The machine as a sentence names it; an unknown or missing one is said as such, never guessed. */
export const machineName = (m) => NAMES[m] || 'another machine';

/**
 * The message that restarts a moved session's turn. It shows in the feeds as the prompt that turn
 * answers, so it is a bare label saying what sent it, never a word like "Continue", which a session
 * that had just proposed something would take as the user approving it.
 */
export const movedMarker = (from) => `[Moved from ${machineName(from)}]`;

const [BASE, MID_TURN, BETWEEN_TURNS, SELF] = fs.readFileSync(new URL('../moved-session.txt', import.meta.url), 'utf8')
  .split(/^---$/m).map((s) => s.trim());

/**
 * The system note for a session moved from `from` to `to` because of `why`. `how` is 'mid_turn' (cut
 * off and restarted), 'between_turns' (resumed idle) or 'self' (it moved itself, after its turn ended).
 */
export function movedNote({ why, from, to, how, home = os.homedir() }) {
  const fill = (s) => s.replaceAll('{why}', String(why)).replaceAll('{from}', LONG[from] || 'another machine')
    .replaceAll('{to}', LONG[to] || 'this machine').replaceAll('{home}', home)
    .replaceAll('{marker}', movedMarker(from));
  const tail = how === 'self' ? SELF : how === 'mid_turn' ? MID_TURN : BETWEEN_TURNS;
  return `${fill(BASE)}\n\n${fill(tail)}`;
}

/**
 * A session that moved ITSELF (transfer_session on its own row) is not closed on the spot: the call
 * arrives mid-turn, and closing then cuts that very call off, which Claude Code records as the user
 * rejecting it, and the process can run one more turn on the old machine obeying that. So the data MCP
 * stamps `move_after_turn` ({ to, show, at }) instead, and the session's host moves it once a turn that
 * ended after that moment has been published (data-layer migration 00246).
 *
 * Whether the move is due now: the stamp is there, the turn it was asked in has replied, and the
 * process is not mid-turn again. Null otherwise.
 */
export function dueMove(row, tail, busy) {
  const m = row?.move_after_turn;
  if (!m || row.status !== 'resident' || !['mac', 'pi', 'fly'].includes(m.to)) return null;
  if (busy || !tail?.replyAt || Date.parse(tail.replyAt) <= Date.parse(m.at || 0)) return null;
  return m;
}
