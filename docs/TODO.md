# Open work — voice pipeline

Running list so nothing gets lost between sessions. Companion to [ARCHITECTURE.md](../ARCHITECTURE.md).

---

## Not started

### Dictation leaks into the Mac listener when the always-on brake lifts

Push-to-talk dictation (Hammerspoon) is captured by the Mac's own always-on listener. The ESP is
not the leak: it stays muted for the whole dictation. In one day's logs 3 of 37 dictations leaked,
and all three line up with the brake releasing partway through the dictation.

**Mechanism:**
- Hammerspoon mutes with a one-shot `pkill -USR1` to whatever `listener.py` / `wakefree.py`
  processes exist at that moment (`~/.hammerspoon/voice.lua:105`).
- The brake releases in `worker/worker.py` (the `wakefree_autooff_at` check) once the cooldown has
  passed and no `voice_presence.heard_jared_at` is newer than `AO_REARM_QUIET_S`.
- Both voice checks are muted during a dictation, so a dictation reads as silence, and the release
  check never looks at `voice_muted`.
- Re-enabling always-on spawns a fresh `wakefree.py`, which starts in the listening state
  (`_resumed.set()`, `voice-id/wakefree.py`). It never received the USR1, so it records the rest of
  the dictation.

**Fix, gated on confirmed state (no timers):**
1. **Dictation is state, not a signal.** Hammerspoon holds a "dictating" state for the whole
   recording, alongside the signals. The listener passes its current mute to every child it spawns
   (wake-free and the sensor), and `wakefree.py` starts muted when a dictation is active. The
   listener's boot reads the real state instead of blindly writing `voice_muted=0`
   (`mac-listener/listener.py`, right after the persisted-toggle reads). `_apply_mute` signals every
   live child, not only while wake-free is on.
2. **The brake never releases while `voice_muted=1`.** Add that to the release check.
   Open question for the owner: should a finished dictation also count as a confirmed voice check,
   so the quiet window restarts when the dictation ends?

**Sibling bugs, same area:**
- A listener self-restart mid-dictation unmutes the ESP through the boot write above.
- The Fly server re-reads always-on on every frame, so a brake landing mid-capture switches that
  capture to plain silence detection and ships it without speaker verification. Latch the mode when a capture starts.
- Leaked dictations are recorded as ignored turns, and those count toward the 3-ignored brake, so
  one leak can help re-trip the brake.

### Set the confirmed-span accept bar from ESP data — the gate is OFF (row = 0)

The span re-verify at accept (ARCHITECTURE.md, wake-free capture) is deployed on both mics but
`voiceid_accept_threshold` is 0, so it only measures. A bar of 0.22, chosen from close-mic recordings
and synthetic other voices, drops real far-field ESP commands (one scored 0.20 as a whole clip with
confirmed windows of 0.33/0.31/0.27). Scoring now uses the confirmed span, but the bar still has no
far-field evidence behind it.

Both mics log `confirmed span sim=…` on every accept. After a few days of ESP-captured commands:
the lowest span score of a REAL command is the floor; any accepted turn that came back `__IGNORE__`
shows what a TV clip scores. Set the row between them (no deploy; the server re-reads it live, the
Mac at its next respawn). If nothing separates them, the lever is enrollment, below.

Second lever, unchanged: enroll far-field exemplars from the ESP itself (`/enroll-start`,
ARCHITECTURE.md) so the owner's voice on that mic scores higher than the TV does.

### The ESP's speaker-ID runs on a starved CPU (Fly shared-cpu-1x) — deferred, not upgrading yet

**Condition.** `jared-voice` is a `shared-cpu-1x` machine. Fly gives a shared vCPU 5ms of every 80ms
(6.25% of a core) plus a burst balance of at most 500s that refills from unused time; once the balance
is spent the scheduler throttles the task for the rest of each period, which shows up as CPU steal.
The wake-free path runs one ECAPA encode (~0.2s when the core is free) every 0.7s while there is
sound in the room, so with the TV on it needs roughly a third of a core for hours and drains the
balance every evening.

**What it looks like.** Measured during a real command:

- `/proc/stat` steal 36% over 10s with the box 60% idle; `/proc/pressure/cpu` some avg10=48%
- `ECAPA encode SLOW` warnings of 1.3s, 6s, 13s, 45s (the last for a 14.7s clip) — normal is 0.2s
- captures dropped as `never confirmed Jared (3.8s, sims none)`: no check finished inside the 3.5s
  abort window, so the ESP could not evaluate the speaker at all
- endpoints stretch (the two closing misses took ~5s instead of ~1.5s), so trailing TV lands in the
  clip; and the event loop starves so the ESP's own ws heartbeat fails and it reconnects mid-command
  (`ESP32 connected` while the previous handler was still finishing a capture)

The cgroup throttle counters (`/sys/fs/cgroup/cpu,cpuacct/cpu.stat`) read 0 — it is hypervisor
steal, not a cgroup quota, i.e. Fly's shared-CPU policy working as documented. The Mac never shows
this; it is specific to the ESP path.

**To check it any time:**

    fly ssh console -a jared-voice -C "sh -c 'A=\$(head -1 /proc/stat); sleep 10; head -1 /proc/stat; echo \$A; cat /proc/pressure/cpu'"
    fly logs -a jared-voice | grep 'encode SLOW'

(the 8th number on the `cpu` line is steal; compare the two samples).

**Options, none taken yet (decision: document it, do not upgrade now):**

1. `fly scale vm performance-1x -a jared-voice` — a dedicated core, no burst mechanism. About $32/mo
   for 2 GB against about $11/mo for the current box (Fly pricing page, ams prices; iad is close).
   Simplest.
2. Cut the duty cycle: check every 1.4s instead of 0.7s while unconfirmed, and/or skip checks when
   the trailing window's energy profile matches the running TV floor. Cheaper, slower to confirm the speaker,
   and the balance still drains on a long TV evening.
3. Move the ESP's speaker-ID off Fly. The Pi is the natural host (always on, event-driven) but it is
   4 GB with swap in use and ECAPA+torch is ~400 MB resident — budget its memory before
   choosing this. The Mac is intermittent and so cannot be the only gate for the ESP.

Until one of these lands, expect the ESP to miss commands and hold the light on for long stretches
whenever the TV has been on for a while; the Mac mic is the reliable one in that state.

### The Mac yields its capture to the ESP, and that is a single point of loss

`wakefree.py` drops its own finished capture when the ESP has confirmed the speaker more recently
(send-suppression: "the other mic will send the complete one"). If the ESP then fails to send (starved
encodes, or the accept gate), nothing runs. The
worker already collapses two captures of one utterance to the fullest transcript (`_same_utterance`),
so the capturer-side suppression is redundant with it EXCEPT that the worker's hold is bounded by
`MAX_HOLD_S` (25s): with the ESP this slow, a Mac partial would run before the ESP's fuller capture
arrived, and the fuller one would then be dropped as its duplicate. So removing suppression is only
safe once the ESP path above is fast. Revisit together with that item.

### The always-on brake kills a confirmed capture mid-flight

When the brake trips (three ignored turns) while `wakefree.py` has a confirmed capture open,
`set_wakefree(False)` kills the process, its `voice_requests` row stays `transcribing` until the
worker's 90s sweep errors it, and the ESP blink + floor lamp stay on for those 90s. The
row for a capture that was already accepted should be closed by the process itself on the way out, or
the stop should wait for the in-flight capture to finish before the kill.

### `fly logs` for jared-voice holds only about a hundred lines

Per-check lines are folded into one `sims a/b/c` summary per capture so that buffer reaches back past
the last command; if history is still too short in practice, ship the logs somewhere durable.

### Countdown on the red "blocked" state

Requirement: the blocked indicator shows how long until always-on comes back. The release time
exists only inside the worker's check today: `max(brake start + AO_AUTOOFF_COOLDOWN_S, newest
heard_jared_at + AO_REARM_QUIET_S)`, landing up to 60s later because of the check interval.

The worker writes that time to `app_settings` (e.g. `wakefree_rearm_at`) whenever it changes, and
"held" while a dictation holds the brake (fix 2 above). The hub side is in status-hub's
`docs/TODO.md`.

---

## Session hosts (orchestrator, pi-desk, fly-desk)

### A moved session that was waiting on its own background command never wakes

An evacuation gives the carry-on note only to a session whose row reads `working`. One that ended its turn
waiting for a background command (`bg_shell` or `bg_agents` on its row) is resumed with no words, or parked
to fit the next arrival, and the command it waited for was on the machine that stopped: nothing wakes it
(each is named in one error, `lostBackgroundReport`). Seen 2026-12-27: eight of the nine sessions moved off
the Mac at 14:55 were in this state.
A move for memory does the same to one session (`onHeavy` in `pi-desk/index.js`: only a mid-turn session gets
the marker). Seen 2026-12-28 20:34, incident 2910: an incident session ended its turn waiting on `tsc` and a test
run, those commands held 382 MB against the Pi's 300, and it landed on the Mac idle with its edits uncommitted
in the Pi's checkout until another session messaged it. `moved-session.txt`'s between-turns note also tells such a
session that it was waiting for Jared, which is wrong here. Proposed: for a memory move or a transfer (one
session), restart it with the marker and a note naming the lost command and where uncommitted edits are; for
an evacuation (many at once), keep reporting only.
Options: resume each with a note that its background command is gone (each costs a turn over its whole
context, and all but one or two land on Fly), or leave it parked and report it by name. Jared's to choose.


### One slow command holds up every command behind it

Both drains run commands one at a time. A launch that clones, or a wake of Fly, holds the commands behind
it; lateness is judged when the queue is read, so they are no longer sent to Fly as expired, but they
still wait. Follow-ups and stops run outside the loop on both hosts; launches and resumes do not.

### pi-desk

- A row whose launch is still in progress can read as `evicted` for one tick (`reconcile` sees no pane
  yet).
- `bindWhenUp` asks tmux once a second for up to 90 s after every launch. The process's session record
  appearing is a file event (`fs.watch` on `~/.claude/sessions`).

### The Mac orchestrator

- `registry.js` scans every 15 s and `repos.js` every 60 s; the idle reaper runs `ps` each tick.

### Restarts of the Mac host

- If queueing the resume of a session cut off mid-turn fails after its row is parked, it is reported and not
  tried again; one launched under 90 s before the restart is parked and not resumed; and when only the Codex
  process list fails on the first tick, Codex sessions cut off mid-turn are parked without a resume.

### No tests

`pi-desk/index.js` itself, whose handlers take the database and tmux from module scope (only the modules it
calls are tested: `arriving.js`, `finish.js`, `moved.js`, `tofly.js` and the like); `applescript.js` and the
real tmux closing; in `deskSessions.js` `markTtyRead`, naming, `watchLaunched` and the watcher's hooks.

## Worker

- The signature on a `voice_requests` row does not cover `capture_start`, `capture_end`, `client_now` or
  `timing` (`cut_off`, `supersedes`), which decide dedupe and the cut-off directive. A `done` row set back
  to `pending` within the hour runs again.
- An idle cycle makes six or seven reads a minute (pending, stuck-`transcribing`, untranscribed, presence,
  reclaim, the governor), against the one CLAUDE.md § The slow polls describes.
- The always-on re-arm check reads `app_settings` every 5 minutes (60 s while the brake holds); that table
  is in the realtime publication.
- `ping_esp_led` sends each ping on its own thread, so on a very short command `off` can overtake `blink`; the
  180 s safety timer clears it.
- No tests: `transcribe.py`, the brake's passive voice sensor.

## Where a command's time goes (2026-12-20 to 12-27, 223 commands)

All from the watch (90) and the hub's typed and pressed inputs (133); 222 ran on Fly.

| stage | median | p90 |
|---|---|---|
| hub: receive → row queued (transcription 0.28 s of it) | 0.53 s | 1.34 s |
| row queued → worker starts | 1.00 s | 1.44 s |
| worker: prompt built and sent | 0.22 s | |
| first model output | 1.55 s | 3.1 s |
| model: first output → done | 13.8 s | 32.5 s |
| end to end | 16.8 s | 36.5 s |

The model stage is a median of 3 model turns at about 4.5 s each, on about 110k tokens of context; one
turn is 4.4 s, six or more 30.7 s. The watch's upload before the hub has the clip is 2.1 s median, 14 s
p90.

Waits that could come off the path, none built:

- A pressed command reads `voice_presence` ("is a room mic hearing him") before it is claimed, about 0.1 s,
  and can be held up to `MAX_HOLD_S` (25 s) while one is. A press is already a complete command.
- `sweep_stuck_transcribing` reads before the pending read on a wake.
- `push_activity` is a synchronous POST (2 s timeout) before the model starts and on each tool call.
- The realtime socket is recycled every 300 s with a 5 s gap, in which pickup falls to the poll.
- On the ESP path the server opens three TLS clients per command and waits for the second transcriber
  (`alt = await second`) before the row is queued; a wake-word capture waits `HANGOVER` 3.0 s after speech.

## Server and capture

- The firmware's I2S DMA buffer (4 × 256 samples, 64 ms) is smaller than one 80 ms frame.
- The server's frame loop is blocked from accept through transcription to the queue write, so audio
  arriving then is not read.
- The keep-alive bar differs between the mics (Mac `THRESHOLD − 0.16`, ESP `min(thresh, 0.14)`) and is not
  in `shared/endpointing.py`.
- The presence beacon's POST is not checked; the ESP-offline report fires once; the Govee sync runs in the
  background with nothing watching its exit.
- The firmware never restarts itself after a long link failure.
- The Mac listener (disabled) signs wake-word commands `always_on: True`; `wakefree.py` makes one Groq
  attempt, closes a row unguarded (`wakefree.py:419`), and `wakefree.out.log` has no rotation.
- An encoder that crashes at accept loses that capture with only the handler's general error.
- By reading only: `transcribe.py`'s two Groq timeouts plus the OpenAI fallback can reach about 90 s, the age at
  which the worker ends a stuck `transcribing` row, so a transcript arriving at the very end could be dropped.
- No tests: `transcribe.py`, `voiceid.py`'s model code, enrollment, `led.py`'s timers, `esp.py`; `wakefree.py`,
  the listener, pi-audio and the firmware.

## fly-desk: deploy with no session running there

`jared-desk-fly` runs its image's copy of `orchestrator/src/realtime.js`, without the second join after a drop
(`RENEW_MS`). `fly-desk/deploy.sh` restarts the machine and cuts every session on it, so run it from the Pi or the
Mac once `get_sessions` shows none working on the Fly machine. Remove this section then.

## rented-desk: before `app_settings.rented_desk` leaves `off`

1. **A decision.** The Claude login there is the account's own, and a session has Bash and WebFetch and can
   read `~/Library/Keychains`. § The rented Mac in the shared CLAUDE.md rules out a login that opens more
   than the one job.
2. Redeploy `fly-worker` and `fly-desk` from current data-layer, as the README says, and send the host's
   current code (`rented-desk/deploy.sh`).
3. One hand-signed command through `test` mode: open, follow-up, stop, end, and the bundle taken back.

Known limits that do not block it:

- A command claimed and then orphaned by a crash of the host is never recovered or answered. The login's
  functions (data-layer migration 00403) have none that lists its `running` commands.
- With a bell that is subscribed and silent, the first command is found only by the 5-minute backstop and
  refused as late (`LATE_MS`, 120 s); that is when the channel is reported and joined again. Returning a
  pending count from the beat it already makes every 30 s would close it.
- `sandbox.sb` lets a session write in every session's checkout and read `~/.ssh`, `~/.local` and
  `~/Library/Application Support`. Everything `check-sandbox.sh` tries answers as written (2026-12-27).
- pi-desk's retention forgets its parked rows after 14 days, after which `work.sweep` deletes the checkout.

## Failures nothing reports yet

- `mac-listener/listener.py` and `worker/voice_worker/waker.py` do not notice a realtime socket that is dead or
  has no channel joined; their 5-minute rebuild bounds the gap. petlibro-mcp `collector.py` `socket_dead` is the pattern.
- `orchestrator/src/commands.js` `deliver`: words that reach the transcript after `DELIVER_CONFIRM_MS` are reported
  as not delivered, so a resend doubles them.
- The Mac fails a follow-up to a session that has just moved away, where the Pi passes it on (`pi-desk/moved.js`
  `forwardMovedFollowUp`).
- Two resident rows for one `claude_session_id` are compared by neither desk.
- A session held by a peer message (`Held peer message`) shows as waiting with no dialog, and nothing says so.
- Fly's `/data` free space is checked only at boot.
- Nothing compares the data-layer copies inside the two Fly images with data-layer's own main.
- A move that finds no interrupt line to rewrite (`unmarkMoveInterrupt`) says nothing.
