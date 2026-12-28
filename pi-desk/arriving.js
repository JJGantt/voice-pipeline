// Sessions launched with words they have not answered yet, and sessions this process parked on purpose.
//
// A session's row reads `working: false` from its launch until its first turn starts, seconds to a minute
// or more later on a loaded Pi. Admission reads that row, so when several sessions arrive at once (an
// evacuation) each new one would park the one before it, and the words that one was launched with would
// be lost with it. One launched with words therefore counts as working until it has replied, for HOLD_MS
// at most: past that the row says whether a turn is running. The same goes for a follow-up typed into a
// session already here: commands run beside it, and the row trails the keys, so a launch or the idle reaper
// would close the session with the words just typed into it.
//
// Pure, so it is testable off the Pi; index.js feeds it.

// Longer than reportNeverUp's 90 s wait, so a launch still held has either come up or been reported.
export const HOLD_MS = 180_000;

export function makeArrivals(now = Date.now) {
  const launched = new Map();   // session -> when it was launched with words
  const parked = new Map();     // session -> when it was parked on purpose
  const typing = new Map();     // session -> how many follow-ups are being typed into it
  const prune = (m, ms) => { for (const [k, at] of m) if (now() - at > ms) m.delete(k); };
  return {
    launched(name, words) {
      prune(launched, HOLD_MS); prune(parked, 3_600_000);
      parked.delete(name);
      if (words) launched.set(name, now()); else launched.delete(name);
    },
    parked(name) { launched.delete(name); parked.set(name, now()); },
    /** Run `type()`, which types a follow-up into `name`: the session holds words while it runs, and once
     *  it has typed them, until the reply. `answered` false is for words no turn answers (`/rename`). */
    async typed(name, type, { answered = true } = {}) {
      const at = now();
      typing.set(name, (typing.get(name) || 0) + 1);
      try {
        const out = await type();
        if (answered) { prune(launched, HOLD_MS); launched.set(name, at); }
        return out;
      } finally {
        const left = typing.get(name) - 1;
        if (left) typing.set(name, left); else typing.delete(name);
      }
    },
    /** Whether `name` still holds words it was launched with or sent. `replyAt` is its last reply. */
    holdsWords(name, replyAt = null) {
      if (typing.has(name)) return true;
      const at = launched.get(name);
      if (at === undefined || now() - at > HOLD_MS) return false;
      return !(replyAt && Date.parse(replyAt) > at);
    },
    /** Whether this process closed `name` on purpose since its last launch: not a launch that failed. */
    wasParked(name) { return parked.has(name); },
  };
}

/** The order an evacuation takes sessions in: idle ones first, so the ones cut off mid-turn arrive last
 *  and park them, rather than arriving first and pushing every idle one on to Fly. */
export const evacuationOrder = (rows) => [...(rows || [])].sort((a, b) => (a.working === true) - (b.working === true));
