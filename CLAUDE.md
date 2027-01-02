# Working in voice-pipeline

## Adding latency to a voice command needs Jared's approval first

A command is a person waiting with nothing to look at: every step between the end of speech and the reply
is felt, on every command, all day. **A change that adds a wait anywhere on that path is proposed to Jared,
with how long it adds and why, and built only once he approves it.** The path is the capture apps (the
watch and phone apps in status-hub `apps/`, the Mac listener, the ESP), the upload, the server and the
worker; a wait is anything the command sits on — a GPS fix, a lookup, a confirmation round trip — however
short.

The default is to gather what a command could use off the path: before it (when the app opens, while the
user is speaking) or after it (the worker or a tool fetches it only when the request needs it). Location
is the example: the watch records a fix when its app opens (status-hub `apps/Shared/LocationTrail.swift`)
and `get_location` reads that history; the command itself carries none.

## There is one route, and a fast one asked for by name

Every hub turn, photos included, runs on **Opus at its default effort** (`HUB_MODEL` / `HUB_EFFORT`)
with the full toolset, on the warm SDK client. The one exception is a request whose `route` is `fast`
(the watch's Hub Fast complication): the same turn in Claude Code's fast mode, billed to the Console
key (docs/ROUTING.md § The fast route). There is no fast first responder and no escalation:
quality is chosen over latency. Read `docs/ROUTING.md` before touching the worker's routing (`worker/voice_worker/process.py`): it
covers what every turn is told, how sends are fenced per mic, and what to get right if a faster split
is ever rebuilt (gate by omission from an allow list, never `--disallowedTools`).

`voice_requests.tier` is a dead column: nothing writes or reads it (historical rows only). The two
wake words ("Hey Rhasspy" / "Hey Jarvis") are equivalent triggers — routing is the worker's one
route, and `app_settings.wakefree_route` is likewise an inert leftover row.

## Errors are reported, not just printed

The worker, the Fly voice server, `pi-desk`, the orchestrator, the `voice` MCP (`mcp-voice`), and the
Mac listener and `pi-audio` (both disabled, but reporting when enabled) send their failures, and the
long-running ones their heartbeats, to the ops responder (health/responder/README.md), where a new
incident starts an agent. The Python reporter is the `ops-report` package (github.com/JJGantt/ops-report),
pinned to a tag in `worker/requirements.txt`, `server/requirements.txt`, `mac-listener/requirements.txt`
and `pi-audio/install_onnx.sh`; moving to a new version is bumping every pin, reinstalling the Pi's
`.venv-worker` and the Mac's `server/.venv` (and the listener's or pi-audio's venv if enabled), and
redeploying both Fly apps. The Node reporter is `orchestrator/src/ops_report.cjs` (which `pi-desk` also
loads) and `mcp-voice/src/ops_report.cjs`, copies of that repo's `report/report.js`: edit it there and run
its `bin/sync-reporters.sh`. In the worker a failure is `log_error`, in the server `log.error`, in the
listener and pi-audio `log_error`, in the Node hosts `console.error`. A failure a retry or fallback is
already handling is a warning (`console.warn`, `logging` WARNING, the listener's `log_warning`), which the
responder counts as an occurrence; `log` / `console.log` / `.catch(() => {})` are invisible to it. The Fly
session host reports errors but sends no heartbeat, because it sleeps whenever nothing runs; the MCP
servers' stdio copies do not beat either, because each lives only as long as its worker; the
shared `voice` MCP server (`mcp-voice/src/http.js`) does.

## The worker bills the API in two cases: the subscription's usage limit, and the fast route

Every turn, on every worker (Pi, Mac, and Fly, which holds its own `CLAUDE_CODE_OAUTH_TOKEN`), runs on
the Claude subscription. A run that fails transiently (overloaded, 5xx, network) is retried on the
subscription (`run_subscription`, `SUBSCRIPTION_RETRY_S`; never once it has called a tool that changes something) and then surfaced as an error, never moved
onto the key: that turns a passing "529 Overloaded" on an Opus turn into a Console-billed Opus run.

The one exception is a hub turn started by a press or typed (`is_manual`, docs/ROUTING.md § Sessions
need a press) that the subscription refuses for its
usage limit (`limit_refused`: the turn's `rate_limit_event` said `rejected`, or the CLI's "You've hit
your 5-hour limit"), unless the turn had already called a tool that changes something: the limit can land
mid-turn, and running it again would act twice, so it ends as an error. It re-runs on Codex first (`run_codex`, below), on the ChatGPT plan's own
allowance, and on `SDK_CREDITS`, a second warm client billed to `ANTHROPIC_API_KEY` (which the Max plan's
monthly Console credits pay for), only when Codex could not answer without having started a tool: not
logged in, failed before acting, or at its own usage limit (`codex_limit`). A Codex run that started a
tool and then failed is surfaced, never re-run, since it may already have acted. It is not handed to
another worker, since every worker shares the account. Nothing a microphone heard by itself is re-run there, wake-word captures and
the watch's and phone's listeners included: judging room noise on the key drains the Console
balance. `SDK_CREDITS` connects on first use and closes on the next turn
the subscription answers.

The CLI and the Agent SDK silently prefer the key over the subscription login, so the worker (`voice_worker/config.py`) pops it
from the environment at import into `CREDITS_API_KEY`, and only `SDK_CREDITS` passes it on, explicitly
(with `CLAUDE_CODE_OAUTH_TOKEN` blanked). Nothing else it spawns can inherit it. `pi-desk/launch.sh`
strips it separately (it sources the worker's `.env` itself). Fly holds it as a secret.

When Claude cannot answer for any other reason, a manual hub turn that called no tool is likewise re-run
on Codex (`run_codex`: `codex exec --json` on the owner's ChatGPT plan, the same MCP servers, read-only
sandbox, prompt on stdin; its events say whether it started a tool and whether it hit its own limit),
on any worker where `codex_ready()` (the binary plus a login in `CODEX_HOME`). Each machine needs its own
`codex login --device-auth`: one ChatGPT login copied to two machines breaks when either rotates its
refresh token.

A session either fallback dispatches runs on Codex too: `run_codex` and `SDK_CREDITS` give the data MCP
`DATA_AGENT=codex` (`mcp_servers(codex_sessions=True)`), which is data-layer `start_session`'s default
agent, because a Claude session would hit the same wall. Codex sessions themselves (`desk_sessions.agent`,
`pi-desk/launch-codex.sh`, `orchestrator/src/codex.js`) are status-hub `docs/SESSIONS.md` § Codex sessions.

A reply written on credits or Codex is stamped `voice_messages.engine` (`credits` / `codex`), which every
surface colours (status-hub HUB-INTERNALS § Fallback replies are coloured).

Every SDK turn's `rate_limit_event` also goes to Supabase `claude_usage` (`report_usage`), which is how
the system knows how close the 5-hour and weekly windows are.

## `server/` and `fly-worker/` are build contexts, not source

Two Fly apps, each deployed from its own directory, and most of what they ship is copied in at deploy
time. Editing a copy is lost work; edit the source.

- **`server/` → `jared-voice`**: the ESP wake-word/transcription server and the Govee inventory sync.
  `assemble.sh` copies `sync_devices.py` in from the govee-mcp checkout and `endpointing.py` and
  `voicesign.py` from `shared/`. `server.py`, `voice_server/`, `tests/` and the deploy files are genuinely source. Deploy with:

      cd server && ./assemble.sh && flyctl deploy --now -a jared-voice

- **`fly-worker/` → `jared-voice-worker`**: the voice worker. `deploy.sh` copies `worker/worker.py`, `worker/voice_worker/`, `shared/voicesign.py`,
  `mcp-voice/`, the data-layer source and `govee_mcp.py` in (all gitignored), then deploys with the
  newest Claude Code baked in. Deploy with:

      fly-worker/deploy.sh

  Its `entrypoint.sh` also runs data-layer's `timerLampMain.js` (timers on the floor lamp, data-layer README), as a
  process of its own that reports as `fly/timer-lamp`; the Pi and the Mac go first.

  The worker is in an app of its own because, sharing `jared-voice`, a deploy of either restarts
  both and the worker shares one CPU with transcription.

Both scripts take the checkouts from `~/repos/...` on the Mac and `~/data-layer` / `~/mcp-govee` on the
Pi. Over SSH the Mac's flyctl has no token (its login is not reachable from a non-interactive shell), so
a deploy started from the Pi runs on the Pi, with `FLY_API_TOKEN=$(cat ~/.fly/token)` and
`~/.fly/bin` on `PATH`.

## Both mics must endpoint identically

The ESP and the Mac hear the same sentence, and the worker collapses the pair by *recording-window
overlap* (`_duplicate_of_recent`), keeping whichever arrived first. That only holds while the two agree
on where the sentence started and ended, so every value that decides a capture's span (the VAD window
and cadence, the absent-miss ramp, the no-owner abort (`VAD_NO_JARED_ABORT_S`), `PREROLL_S`, `HISTORY_S`, the `BACKFILL_*`
constants and the whole-clip accept defaults) lives once, in `shared/endpointing.py`, which
`voice-id/wakefree.py` imports and `server/assemble.sh` copies into the Fly build context. Change it
there; a value redefined locally in either file reopens the failure below. `VAD_FIRST_CHECK_S` is
per-mic on purpose (the close Mac mic confirms faster) and changes only when a capture is first scored.

When they disagree the failure is silent and total. The mic that closes early enqueues a mid-sentence
fragment; the fragment is discarded as a false positive; the other mic's *complete* capture then
overlaps it and is dropped as the duplicate. Nothing runs, and nothing anywhere reports an error.
Dedupe therefore skips rows whose `result` is in `NO_WORK_RESULTS` — a request that executed nothing
can never stand in for one that would have.

## Never commit a voiceprint

`voice-id/exemplars.npy` and `reference.npy` are biometric data and are gitignored. The live copy
lives in `app_settings.voiceprint`, uploaded by `enroll.py`; regenerate rather than copy one around.

## The slow polls are deliberate

Realtime is the pickup path everywhere here; every poll cadence is a backstop and tightens only when
`isHealthy()` says realtime is down. At 1s the three workers cost ~280k empty reads a day against the
free-plan quota. If pickup feels slow, fix the subscription — do not shorten the poll.

**An idle cycle asks ONE question: is anything pending?** `IDLE_POLL_S` is 60s. Two other reads —
"is a higher-priority worker up?" (`should_defer` → `higher_priority_target`)
and "are there orphaned claims?" (`reclaim_stale`) — answer nothing while there is nothing to claim, so
`claim_one` reads `pending` FIRST and those two run on their own 60s clocks. Deferring is still decided
fresh, before any claim, the instant something IS pending. Putting either back on the cycle costs
~14k reads a day to learn nothing.

Supabase realtime channels do not self-heal: supabase-js leaves a dead channel in `CHANNEL_ERROR`
forever. Subscribe through `orchestrator/src/realtime.js`'s `watchTable` (the worker's
`RealtimeWaker` is the Python twin) rather than calling `.channel()` directly, and pass an explicit
`ws` transport — the Pi runs Node 20, which has no native WebSocket, and supabase-js there reports
"realtime unavailable" and silently polls forever. SUBSCRIBED is not proof either: a channel that rejoins while
Supabase's Realtime server is restarting is answered SUBSCRIBED and then has its subscription deleted, so
`watchTable` joins once more 60 s after any drop, and `onJoin` reads what was written while nothing listened.

## On the Pi, `gh auth setup-git` is a prerequisite

`pi-desk` clones with `gh` (which carries its own auth) but *pulls* with plain git over HTTPS. With
no credential helper the pull prompts for a username, fails instantly in a daemon, and every session
after the first runs against a stale tree. The pull failure is non-fatal by design, so it shows up as
wrong results rather than an error.

## Nothing waits on one machine while another could run it

Fly, the Pi and the Mac are fallbacks for each other, and Fly is always available: `GET
https://jared-desk-fly.fly.dev/wake` starts it. So a desk consumer that cannot run a command now hands it
on at once (`orchestrator/src/route.js`): from the Pi to the Mac when it is beating and signed in, else
to Fly; from the Mac to the Pi when it is, else to Fly. Fly launches regardless, and a memory shortage
there is reported as an error rather than answered with a refusal. A handoff is a new `desk_commands` row
with `payload.target`, and the command that was handed on answers `handed to the Mac as <id> — <why>`,
`handed to the Pi as <id> — …` or `handed to Fly as <id> — …`, which data-layer `followHandoff` follows to
where the work really ran.

What gets handed on: a launch or resume with no room on the Pi; a failure another machine can get past
(`Reroute`: a project the Mac does not have, no Codex login, no incident launcher); a heavy session
(`onHeavy`); and a command that expired before its machine saw it (`COMMAND_TTL_S`, 120s) or was claimed
by a machine that stopped before finishing it (`CLAIM_STALE_S`). Those last two go to Fly, a resume or a
follow-up as a `resume_mirrored` of its conversation with the words riding along, and are reported as
errors: work reaching Fly that way means the machine it was meant for did not take it. A late follow-up
for a session open on the machine that finds it is simply delivered. Lateness is the command's age when
the pass that found it read the queue, so one that waits behind a slow command in that pass is not late.
A command this machine claimed and never finished is sent on only when it did not run: one whose `done`
could not be written (`ranUnrecorded`), or whose session exists (`desk_sessions.command_id`), is finished
as done instead, because sent to Fly the work would happen twice. A `done` write is retried, and a command
that ran is never ended as `error` because that write failed. Pictures move with a handed-on resume by name
(`payload.attachments`), and the machine that resumes it fetches them.

A move is prepared before anything is closed: Fly is woken first, so a destination that will not answer
leaves the session running where it is, and a handoff that fails after the close resumes the session
again where it was.

Sending one to Fly is `orchestrator/src/tofly.js`, shared by both hosts. A conversation already running on a
machine that is up gets the words there as a `follow_up`; otherwise its row is claimed only while it still
reads as it was read, and put back when the move could not be asked for.

`desk_dead_letters` is only for a command NO machine could take — Fly would not wake, or the work cannot
move (a Codex conversation lives only where it ran) — and every dead letter is a `console.error`. The
whole payload is kept, prompt included: a dispatched prompt is usually minutes of dictated speech nobody
can repeat. A dead letter is not a retry queue; retry is a decision made afterwards, from the saved list.

On the Pi and Fly the usual cause of a late command is a `desk_commands` channel that is SUBSCRIBED but
delivering nothing: the 5-minute backstop then finds the row only after `COMMAND_TTL_S`. pi-desk records
every id the channel delivers, and a pending command it owns that was inserted while SUBSCRIBED and never
delivered is reported as `channel deaf while SUBSCRIBED` and the channel is rejoined (`orchestrator/src/heard.js`,
`realtime.js` `rejoin`). A command the dispatcher takes back after 20 s leaves no pending row for that check, so the
backstop on the Pi and the Mac also looks for those (`orchestrator/src/missed.js` `checkMissed`).

Upstream, `data-layer`'s dispatch path checks the target machine is beating AND signed in before it
writes a command at all, because a session launched on an expired `/login` answers "Login expired" and
does nothing. Each desk heartbeat carries `info.login_expires_at` (`orchestrator/src/login.js`, re-read
when the credential store changes); `desk.ts` `machinesReady` and `route.js` `presenceReady` apply the
same rule, and a machine whose login has expired cannot take work, so it goes to the next one.

## A machine that stops answering has its sessions moved

pi-desk on the Pi and the Mac orchestrator POST `https://ops-responder.fly.dev/live` every 5s
(`orchestrator/src/live.js`, `OPS_TOKEN` from the environment or `~/.config/ops/env`). A sleeping Mac
stops beating, which is correct: its sessions are frozen too. A beat that fails while the machine is awake is a counted
occurrence sorted by where it failed (`network down`: the machine's own network, the awake twin of a closed
lid; `responder unreachable`; `answered <status>`), with the cause and the machine's load on a second line of the warning, and
for `responder unreachable` which step hung. Each beat goes over a connection kept open, and again over a new one after 1.5 s
without an answer (`orchestrator/src/post.js`; `orchestrator/README.md` § Connections to Fly that carry nothing), so a miss means
both failed; a beat that landed only the second time is its own occurrence. Three of those in a row restart the Mac orchestrator when it is the one at fault
(`orchestrator/README.md` § A process that cannot reach any host by name). Both
hosts import `orchestrator/src/connect.js`, which gives each address of a host 2.5 s to connect: at Node's default of 250 ms, one
slow connect to a Fly host moves on to its IPv6 address, which home has no route to, and fails as `fetch failed`, `ETIMEDOUT`. The responder declares a machine down after
15s of silence and writes an `evacuate` command (`{machine}`) for Fly, or for the other home machine when
it is live. The consumer that takes it claims every resident session of that machine's worker by marking
its row `transferred` (conditional on it still being resident, so only one machine wins each), resumes
it from the mirror, and restarts a session that was mid-turn with `MOVED_DEAD_MARKER`. On the Pi each
resume passes the same admission as a new session (`makeRoom`: park idle sessions, then the memory and
swap ceiling), and one that still does not fit is handed to the next machine (Fly when the Mac is the one
evacuated): a whole machine's sessions arriving at once on a Pi already past its swap ceiling locks the
board until its 15 s hardware watchdog resets it. Idle sessions are taken first and the ones cut off
mid-turn last, and a session launched with words is never parked for the next arrival until it has replied
(3 minutes at most, `pi-desk/arriving.js`): its row reads `working: false` until its first turn starts.
The same hold covers a follow-up from the moment its command is claimed, because follow-ups run beside launches
and the idle reaper.
A session whose turn was over but was waiting on background work it had started
loses that work's result in a move, or when its process vanishes: nothing wakes it, and `lostBackgroundReport`
(`route.js`) names each one in one error. An idle arrival parked for the next one is normal, and is not reported as failing to come up. Codex sessions and
ones with nothing mirrored cannot move; they are named in the answer and reported as errors. A Mac
session Jared opened by hand or typed into at the Mac never moves (`route.js` `staysOnMachine`): it is
work in front of him, and a closed lid or a Wi-Fi drop must not take it away.

**A message accepted for a session is in the conversation that carries on, once, or it is an error**
(`orchestrator/src/undelivered.js`). The mirror ends at the last upload, so words that reached a machine as
it lost its network are only in its own transcript, while their command already reads `done`; and
`desk_sessions.working` reads false, because the write that sets it at a turn's start needs the same network.
So neither the command's status nor `working` says whether anything was lost. Two checks do:

- **The machine taking over** (`recoverUndelivered`, in `resume_mirrored` on the Mac, the Pi and Fly, so for an
  evacuation, the hub's and data-layer's failover and a transfer alike) compares the `desk_commands` that
  carried words to the conversation with the mirrored transcript, and sends the missing ones with the resume,
  oldest first, under the sender's message id. A message counts as there only once the model read it (a `user`
  record or a `queued_command`): one still queued behind a turn (`enqueue` alone) is not given to a resumed
  session. Commands older than 10 minutes before the mirror's last record are not looked at, since the mirror
  would hold them. A command the source claimed and never finished is taken over only when the source is
  silent (`payload.evacuated`, or no heartbeat for 45 s), and is finished first so its sweep does not send it
  again. `confirmCarried` marks each `carried to <session>` and reports one that is not in the conversation
  within 3 minutes. A lost slash command is reported, not sent, because inside a prompt it is only text.
- **The machine that comes back** (`reportUncarried`, at the fence below) reads the prompts in its own
  transcript past what it uploaded and reports each one no command shows as carried. That is the only check
  that sees words typed at the keyboard or in the Claude app, which no command holds. They are not sent from
  there: the conversation has moved on, and the error carries the words and the file.

Every command pi-desk sends to the Mac (a hand-off, a transfer, a moved resume) must be claimed within
20 s (`confirmMac`, `pi-desk/macConfirm.js`): the Mac's presence row takes 90 s to go stale, so a Mac that
has just frozen, or gone back to sleep after a few seconds' dark wake, still looks awake, and a command left
for it waits until it comes back. One still pending is claimed (`status=eq.pending`), sent to Fly,
and answered `handed to Fly as <id> — no answer from the Mac in 20s`. It is reported 45 s after it was sent
(`reportUnanswered`): an occurrence when the Mac has not beaten since (asleep), an error when it has, or when
that cannot be read (up and not claiming). It must end as a handoff,
never an `error`: the dispatcher following that command reads an error as a refusal and starts the work on
Fly a second time. Until the Mac beats again, pi-desk treats it as away (`unansweredSince`).

The machine that comes back must not keep a moved session (**fencing**): each reconcile tick closes a
live process whose row is `transferred`, or whose conversation another worker holds resident, when the
process started before that move — pi-desk kills the tmux session, the Mac closes the tab — and never
writes the row back to resident. A process started after the move is a deliberate resume (by hand at the
Mac, or under the row's own name) and is left alone. The Mac's `adopt` applies the same test, so a tab
left from before the move is not revived as a hand-opened session. A session the machine is handing over
itself (`transfer_session`, a self-move included) is skipped by that test until its own close is done
(`beginHandover` on the Mac, `handingOver` in pi-desk): its row is marked `transferred` before the
process is closed, so a tick in that gap would otherwise fence it and report the machine's own move as
one made while it was away.

On the first tick after a consumer starts, a resident row whose process is gone and which was `working`
did not end: it died with the machine. It is parked and resumed with `RESTARTED_MARKER`, and reported as
an error, unless another machine already holds it.

## A desk command runs only if one of the session-starting machines signed it

Anything holding the Supabase service key can insert a `desk_commands` row, and a row is a Claude session
with whatever prompt it carries. So both drains call `refuseUnsigned` (`orchestrator/src/desksign.js`) on
every pending row before anything else, and every insert here goes through `signedRow`. The token covers
the id, the kind and the payload (canonical JSON, since jsonb reorders keys); a row whose payload changed
after signing is refused like a forged one. `SIGNERS` in that file is every signer's public key: the hub,
the Mac, the Pi, `fly-worker`, `fly-desk`, `responder`. Each signer's seed is `DESK_SIGNING_KEY` or
`~/.config/desk/signing-key`; an insert without one throws rather than writing a row the hosts would drop.

A refused row is claimed, marked `error` with `refused: <why>`, and reported. A token is good for an hour
(`MAX_AGE_MS`), so a genuine command left for a machine that was off longer than that is not run either;
its payload goes to `desk_dead_letters` (`genuineButStale`). Turning `ENFORCE` off makes
it only log `would be refused` and run the row: for rolling out a new writer, never as a fix.

## A voice request runs only if a voice writer signed it

A pending `voice_requests` row is a full turn with every tool, and anything holding the service key can
write one. So the worker checks every row's `token` (`worker/voice_worker/signing.py`, over
`shared/voicesign.py`) before it groups or claims anything, and again on the row its claim returns. The token
covers what decides the turn: `transcript`, `alt_transcript`, `source`, `always_on`, `about_id`,
`attachments`, `route`. Since `source` and `always_on` are signed, `is_manual` can trust them.

It is written in the same write that hands the row to the workers, by whoever does that: the hub
(status-hub `lib/rowsign.js` `signVoiceRequest`, every insert in `routes/voice.js`), the jared-voice server
(`server/voice_server/lifecycle.py`, at the PATCH that sets the transcript), the Mac listener and wakefree,
the `voice-fallback` edge function (data-layer `supabase/functions/voice-fallback/voicesign.mjs`), and the
Mac worker's local Whisper (`transcribe_local`). A row opened at capture-accept and filled in later is signed at
the fill, and that write sets every covered field again, so a field changed in between does not survive.
The Mac transcribes an `untranscribed` clip only when the row is signed and its clip is `<id>.<ext>`,
because the transcript it writes carries the Mac's own signature.

`SIGNERS` in `shared/voicesign.py` is every public key: `hub` (`HUB_SIGNING_KEY`), `mac` (the Mac's desk
key, `~/.config/desk/signing-key`), `jared-voice` (Fly secret `VOICE_SIGNING_KEY`), `voice-fallback` (the
function secret `VOICE_SIGNING_KEY`). A new writer gets its own seed and a line there. The digest is
canonical JSON and must come out byte for byte the same in Python, the hub's JS and the function's
WebCrypto: the three test suites pin one vector (`worker/tests/test_signing.py`). A Python writer without a
key writes the row unsigned and logs an error, so the worker refuses and reports it instead of the command
disappearing at the writer.

A refused row is ended `error` with `refused: <why>` in one conditional write, and reported. `ENFORCE` in
`signing.py` off makes the worker only log `would be refused` and run the row: for rolling out a new
writer, never as a fix. Accepted rows log `signed by <signer>`.

## Status `fallback`: claimed like any command

A `voice_requests` row with status `fallback` came through Supabase's `voice-fallback` edge function
(data-layer), because the hub (Fly app `jared-status-hub`) did not answer. The workers are separate apps
and machines, so they are usually still up. Every worker reads `fallback` rows in the same query as its
`pending` ones and claims them by the same rule: `WORKER_PRIORITY` (Fly, Pi, Mac), skipping a worker
whose heartbeat is stale, each next one once the healthy one ahead has had `FAILOVER_S`
(`worker/tests/test_claiming.py`). The run is an ordinary hub turn on the
fenced SDK client with `fallback_directive` appended (it may start the troubleshooting session with
`start_session`, which every pressed turn may); `_hub_unreachable` skips the pushes to the hub for its duration, since each would
only spend its timeout. Status-hub `docs/WATCH.md` § When the hub does not answer has the watch's half.

## Reading a session: two handles, two columns

`desk_sessions.tty` reaches a Mac session (its tmux pane, or the Terminal tab of one opened by hand); `transcript_path` reads what any session
said. A tty is not a transcript path; keep the two apart.

## A process's conversation is read from Claude Code's own record — never matched or guessed

(For a Codex session it is read from the rollout file its process holds open — `orchestrator/src/codex.js`.
The same rule holds: read, never inferred from which rollout is newest.)

The Mac recognises `claude` processes it did not start — a terminal opened by hand — and
publishes them into `desk_sessions` with `origin='adopted'`, so liveness and the last reply work the
same for everything running. Adoption writes only `desk_sessions`, never `desk_focus`: unpinned, focus
is computed from activity (`active_at`), not stored.

Which conversation a process is in comes from `~/.claude/sessions/<pid>.json`, which Claude Code keeps
for every live process: the conversation id (the transcript's filename) and the working directory. It
rewrites the id on `/clear`, deletes the file when the process exits, and says whether a turn is in flight
and since when — the source of `working`, and of `active_at` while a turn is in flight. Once idle,
`active_at` comes from the transcript instead (`turnBoundary` in `transcripts.js`): Claude Code moves
the record's time for work nobody asked for — an idle compaction about an hour after the last turn —
and trusted then, it restamps a quiet session and lifts it to the top of every list. For the same
reason, injected context between turns (a compaction summary, the caveat before a park's `/exit`)
starts a turn in `readTail` only if the model answers it. `orchestrator/src/discover.js`
reads it on both machines; on the Pi the tmux pane's pid is claude's because `launch.sh` `exec`s it.
Do not match transcripts by birth time or recency: every session in the home directory shares one
project directory, so each new session there looks like a `/clear` of every older one, and rows end up
reporting each other's words.

A row belongs to a PROCESS (`pid`), not a Terminal tab: a later `claude` in the same tab is a new row,
and a row whose process has exited is closed. A process whose conversation already belongs to a row
revives that row rather than making a new one, which is what a manual `claude --resume` looks like.
A `ps` that fails (past its 10 s timeout on an overloaded Mac) answers null, and the tick leaves every row as it is:
read as an empty list, it closes every running session and messages to them are refused as `has ended`.
pi-desk's `listPanes` throws for the same reason: a session whose pane read as empty is killed as finished.

`ps` must list `comm` LAST. macOS truncates it to 16 characters when another column follows, and a
`claude` launched by full path then reads as `/Users/jaredgant` and is not seen at all.

**A session outlives its transcript.** `/clear` starts a fresh file while the process keeps running.
Each tick reads the process's record again and rebinds the row to whatever conversation it names,
resetting `mirror_offset` because the mirror is keyed by session id — and clearing the ABANDONED
conversation's mirror (`mirrorReset`) as it goes. Nothing will ever point at those parts again: the row
names a different conversation from that moment, so retention cannot reach them either. Without that
they stay in the bucket for ever. A session's NAME is refreshed every tick too, in order of authority:
a name the user chose beats the label the router wrote at dispatch, which beats Claude Code's own
generated title.

A user name is set two ways, and they are the same act: `/rename <name>` typed into the session, or
ctrl-R in the session picker. Both make Claude Code write a `custom-title` record into the transcript,
which is what gets read back here.

**Renaming from the hub or by voice sends `/rename` into the live session** rather than writing that
record ourselves. Appending the record directly works for everything that READS the
transcript, but the running session never re-reads its own file, so its terminal tab keeps the old
title. `/rename` renames the session itself — tab included — and it writes the record for us.

That order is the point. A generated title describes the content, so **two different sessions about
the same subject get the same name**. The only reliable way to tell two apart is to name one.

**This is Mac-only on purpose.** A transcript only rolls when someone types `/clear`; COMPACTION does
not roll it — it writes `compactMetadata` and `isCompactSummary` records into the same file (verified
across the transcripts on disk). Pi sessions are headless in tmux with nobody typing in them, so
there is nothing there to follow. Adding the same rebinding to `pi-desk` would be code for a case
that cannot happen unless someone attaches to the tmux session and clears it.

## Nothing in here is kept for ever

`sweepRetention` in `pi-desk` is the retention rule for this system, on the always-on machine: closed
sessions (`ended`/`transferred`) go after 7 days, parked ones (`evicted`) after 14, the `desk_commands`
log after 30, and `voice_requests` — the raw captures — after 7, together with the phone recordings
behind them in the `voice-clips` bucket. `voice_dictations` (speech the hub transcribed to be typed into
a session, with its clip in the same bucket) goes after 7 as well. All tunable by env. Photo attachments are the one exception:
the hub sweeps its own `voice-attachments` bucket after 7 days.

Deleting a voice request does **not** delete the conversation: `voice_messages` has no cascade from
it (verified by deleting one and counting), so the readable thread survives and only the capture row
goes.

Deleting a row does not destroy a conversation — the transcript stays on disk on the machine that ran
it, and `claude --resume` still works. What goes is the row that OFFERS it in the pane, plus the
mirrored copy in storage, cleared in the same step so the bucket cannot fill with transcripts of
sessions nothing can name any more.

Claude Code's per-conversation scratch directories (`/tmp/claude-<uid>/<project>/<id>/`) go the moment
their conversation stops running (`pi-desk/scratch.js`): on the Pi `/tmp` is RAM, an idle tmpfs page
lands in zram swap, and swap over `MAX_SWAP_PCT` sends every new launch to another machine. A parked session resumes
with an empty scratch directory. The scratchpad proper (`/tmp/claude-<uid>/s/<number>/`) names no conversation, so the
same sweep takes it once nothing has written to it for 6 hours and no process has it open.

Dead letters are deliberately exempt: an unretried one holds words the user may still want, and a
retried or dismissed one is a decision worth keeping.

## Moving a session between machines

A session is an append-only transcript plus a working directory, so handing one over is copying the
file and resuming it. Both consumers mirror every transcript to the `transcripts` storage bucket AS IT
IS WRITTEN (`mirror.js`): the transcript watcher (`sessionWatch.js` `onAppend`) uploads at most every
3s while a session writes, so a session can be moved mid-turn, from its first prompt on, losing at most
those seconds. The reconcile tick's mirror at the end of a turn is the net under it. A storage request that
gets no answer is sent again at once, three tries in all (`send`; every one is safe to repeat), because a session closing
or moving has no later tick, and each drop is an occurrence. It says why on the second line (the socket's error, the bytes,
how long it ran, the connection's age and how many requests it had carried), which the responder keeps without it changing the watch the first line is counted under. Only the delta goes
up — one transcript here is 16MB and a turn adds tens of KB — as `<claude_session_id>/<offset>.part`, and
`desk_sessions.mirror_offset` is how much is already there. `mirrorUp` uploads whole lines only (a record
half-written at the moment of the read goes up whole next time), and uploads one at a time per
conversation from the furthest offset this process has reached, because parts are keyed by offset and two
uploads from one stale offset would overlap. `mirrorDown` drops any overlap it still finds, and rewrites the paths a few MB at a time (`localizedPieces`): a transcript passes 100 MB, and rewritten as one string it runs the Pi's host out of heap. Every part is a separate request for the machine resuming it (about 0.4s each), so once a conversation has 20 parts `mirrorUp` folds the file back into as few parts as fit and deletes the rest. No part is over 40 MiB (`maxPart` in `mirror.js`), tails and compactions alike, because storage refuses any object over the project's 50 MiB file size limit with `413 EntityTooLarge`, and a week-long transcript passes that; `mirror.js` reads a transcript asynchronously and only the parts it sends, because one blocking read of a 178 MB transcript holds pi-desk for 6s on an idle Pi and longer on a busy one, with no `/live` beat, which the responder counts as the Pi being off the network; a compaction skips the full parts already up, and writes the rest highest offset first so storage never holds a gap; a mirror left with many parts (a parked session that has not uploaded since) still downloads in parallel, and `mirrorCompact` folds one from storage alone. The watcher's
upload re-reads the row first and mirrors only a session still resident on this worker, so a copy left on
a machine that a session moved away from cannot write over the mirror its new machine appends to.

Parts are named by byte offset in the file of the machine that wrote them, and `localize` changes the
file's length whenever the two machines' home paths differ in length. So `mirrorDown` records when the
file it wrote differs from the mirror's bytes, the resumed row starts at `mirror_offset` 0
(`mirrorOffsetAfterDown`), and the first upload from offset 0 replaces the whole mirror with this
machine's file (`uploadTail` → `replaceParts` forced). Appending at the old offsets instead leaves a gap
or an overlap in the middle of the conversation for whichever machine resumes it next.

A swept row takes its conversation's mirror with it only when no other row names that conversation
(`pi-desk/finish.js` `forgetRows`): a conversation leaves a closed row behind on every move and resume.

A session moved mid-turn is closed with C-c: by the Pi for memory (`pi-desk` `onHeavy`), or by a
`transfer_session` someone else sends while it is working, on the Pi or the Mac. Both send `[Moved from <source>]` as the prompt
that restarts the turn, plus the moved note (`orchestrator/src/movednote.js`, which names the real source
and destination; the Pi and Fly put it in the system prompt through `launch.sh`'s eighth argument, the Mac
through `openFreshTab`); without them the session resumes idle and the task stops. Claude Code records the
C-c as the user rejecting the step it was on, with an instruction to stop and wait. On the way down
`mirrorDown` rewrites those records (`unmarkMoveInterrupt`) when the command says `moved` + `mid_turn`;
without it the resumed session obeys the fake rejection and the work stops. The records are not always in
the last turn: a background task that finished just before the C-c queues a notification, and the old
process answers it with one more turn before it exits, so the rewrite looks past turns a
`<task-notification>` started.

A session that moves ITSELF is never cut off. Its `transfer_session` stamps `desk_sessions.move_after_turn`
(data-layer, migration 00246) and tells it to end its turn; the host transfers it once that turn has
replied (`moveAfterTurn`, `dueMove`), with `self` in the payload, and the destination starts its next turn
with the marker and the note's "it moved itself" ending. Closing it inside its own call is what made the
old machine answer Jared that the move had been cancelled.

The one rewrite that makes a transcript portable is the home directory: `/Users/jaredgantt` on the
Mac, `/home/jaredgantt` on the Pi, `/data/home` on Fly. `localize()` does it on the way down, on whole
path segments only. Without it the resumed
session points at a directory that does not exist.

**ONE WRITER, ALWAYS.** `claude --resume` on a transcript that is live elsewhere does not reattach —
it starts a second process replaying the same file, and the two diverge with one id between them. So a transfer is
claimed by the machine GIVING THE SESSION UP: it closes the session, flushes the last of the mirror,
and only then enqueues `resume_mirrored` for the destination.

When the source machine is unreachable there is nothing to close and nothing left to flush, so the
destination is asked directly and the old row is marked `transferred` (an `evacuate`, or a sender moving
a session to deliver a follow-up). That is the case the whole mechanism exists for — the laptop is shut
and the work should carry on — and it costs at most the last few seconds the session wrote. The source,
if it comes back, closes its copy (fencing, above).
A follow-up to a session whose machine is asleep takes the same path, with the words as
`resume_mirrored`'s `prompt` (plus `attachments` and `msg`), so the destination resumes the session and
answers them; both handlers resolve the prompt with `withAttachments` like any other.

A session that asks to close ITSELF is never closed by a command: closing it mid-turn kills it before
its reply is written. data-layer stamps `close_after_turn` instead, and the host (`closeAfterTurn`,
both machines) parks it once that turn's reply has been reported and the transcript mirrored.
status-hub `docs/SESSIONS.md` has the details.

**Every session the Mac launches or resumes in the background runs headless in tmux**, on a private
server (socket `~/.local/state/voice-orchestrator/desk.sock`, config `orchestrator/tmux.conf`), the way the Pi and Fly run theirs
(`orchestrator/src/tmux.js`). Nothing opens on the screen. The pane's tty is the row's `tty`, and `sendToTty`, `closeTabForTty`,
`closeHuskForTty`, `interruptTty` and `screenOfTty` route a tty on that server to tmux. A session Jared
opens by hand in Terminal (`origin = adopted`), and one launched to be shown, runs in its own Terminal
window and takes the Terminal paths.

**A session on the screen is never in tmux: it runs straight in a Terminal window.** `show` on
`open_session`, `resume_session`, `resume_mirrored` and a transfer to the Mac launches the session in a
Terminal window (`launch` in `applescript.js`, the line ending `exit 0` so the window's shell exits with
it) instead of in tmux. A process cannot move between a tmux pane and a Terminal tab, so `show_session`
(data-layer `session_window`) moves a running session between the two by parking it and resuming it on
the other side with its whole conversation (`moveScreen` in `commands.js`); a session already in a
Terminal window is just brought to the front (`focusTty`). A restart would cut a turn short, so a move
asked for mid-turn is made when that turn ends (`onTurnEnd` in `deskSessions.js`, held in memory: an
orchestrator restart in between drops it). A hand-opened (adopted) session is never sent to the
background. The desk tmux server outlives an orchestrator restart (measured: a server started by a
launchd job survives that job being stopped). Watch a headless one from a shell with
`tmux -S ~/.local/state/voice-orchestrator/desk.sock attach -t <mac-…>`; `tmux.conf` turns the mouse on because, attached, the wheel otherwise reaches
Claude Code as arrow keys, which it reads as prompt history.

**A tmux server outlives its socket file.** Delete the Mac's `desk.sock` (or the Pi's
`/tmp/tmux-1000/default`) and every client answers `no server running` while the server and every
session on it run on, unreachable: on the Mac a follow-up falls through to the Terminal path and fails
`no tab with tty`, and on the Pi liveness would read an empty machine. So a `no server running` answer
is checked before it is believed: `reviveLostSocket` (`orchestrator/src/tmux.js`; pi-desk's
`listHubSessions`) looks for a live detached server on that socket and asks the socket again for up to 3 s,
since a server just starting is in the process list before it answers. If it stays silent, it sends SIGUSR1
(tmux recreates its socket) and reports it as an error. Either way the command is then run once more. By hand: `kill -USR1 <server pid>`.
The Mac's socket is in the home folder because tmux's default, `/private/tmp/tmux-501`, gets deleted
under a running server (seen twice; macOS's own cleaning of `/private/tmp` is the likely cause).

Every tmux call runs with `-u` and a UTF-8 `LANG`: launchd gives the orchestrator no locale, and
without one tmux prints a tab in a `-F` format as `_` (the pane lookup then misses and a follow-up
falls through to Terminal) and mangles non-ASCII pasted text.

**One process per conversation, checked on the conversation.** A conversation collects a parked row
per resume, so `resume_session` looks for ANY resident row with the same `claude_session_id` and
delivers to it, rather than checking only the row it was named by: two resumes naming two parked rows of
one conversation each pass a per-row check, and the two processes then write one transcript.

Every close on the Mac waits for the process to exit (`orchestrator/src/exit.js`: `/exit`, then SIGTERM, then
its terminal taken away) and throws when it will not, so no caller marks a session closed, or resumes it
elsewhere, with its process still writing the transcript.

Closing a session in a Terminal window (adopted ones) is `/exit` typed into the tab, then SIGTERM if
it is ignored. A Terminal TAB does not understand AppleScript's `close` (it answers -1708), so
`closeTabForTty` closes the window only when that tab is the last one in it.

**Terminal's AppleScript sees a macOS-native tab as a WINDOW with one tab.** With
`AppleWindowTabbingMode always`, nine tabs in one window answer as nine one-tab windows, so `count of
tabs` is always 1 and `close w` closes just that tab. Count tabs with System Events instead (`radio
buttons of tab group 1` of the window), or a merged window reads as a pile of separate ones.

`close_window` closes a Terminal window by tty only while nothing but a login shell is on it: it is how
data-layer's handoff agent (which has no Automation grant for Terminal) has the window a `drive_screen`
session opened closed when the drive ends. A program still running there (a script the session started)
is waited out with `caffeinate -w <pid>`, which returns on the process's exit, for at most two hours,
and the window is closed then; each wait is a counted `close_window left open … closing it when that
exits` occurrence.

## Typing into a running session: short text only, and "sent" means the transcript has it

Both machines put a follow-up into a live session by typing it — the Mac into a session's tmux pane
(`sendToTty`, or the Terminal tab of one opened by hand), the Pi into a tmux pane (`typeInto` in `pi-desk/sessions.js`). What they type and how
they confirm it is one contract, in `orchestrator/src/handoff.js`:

- **A message of any length is pasted as it is.** Past about 800 characters or 4 lines Claude Code wraps
  input as `<pasted_content>`, and a session still answers it as the user's request (a long dictation
  pasted at the keyboard arrives that way). `transcripts.js` strips the tags so every surface shows only
  the user's words. A running session's tty is raw, so nothing is cut (20,000 characters arrived intact on the
  Mac). Into tmux the text goes on stdin (`tmux.js` `loadTmuxBuffer`, `load-buffer -`), never as a
  `set-buffer` argument: tmux refuses a command over about 16 KB ("command too long"), which a long
  dictation reaches. Older messages were stashed in `~/.claude-desk-prompts/` behind
  a read-this stub; `unstash`, `readsStash` and `dropEcho` remain only to render those turns, and go
  inert as the files are swept at thirty days.
- **Whatever is typed goes inside bracketed-paste markers, and Enter follows as a keypress.** Without a
  boundary Claude Code can read the return as part of the text and leave the message in the composer.
  The Mac wraps the text in `ESC[200~ … ESC[201~` itself; the Pi uses `tmux paste-buffer -p -r`. The Pi
  must not go back to `send-keys <text>`: it gives no boundary, and a message that is a key name
  ("Enter", "Up") is sent as that key.
- **"Sent" is reported only once the transcript has it** (`awaitSubmitted`). Only a record the user's
  words can be in counts: the session's own text and a tool's output are skipped, or a short follow-up
  ("yes") is confirmed by the next sentence the model writes. Claude Code writes a
  `user` record at once when idle, and a `queue-operation` enqueue carrying the text at once when a turn
  is running (now and then with no text, just after a launch; `queued` accepts that form) — a busy session queues a typed message just as it does one from Remote Control, so there is
  nothing to wait for. Unconfirmed after 8s, the Pi presses Enter once more and waits 8s again; the Mac
  presses nothing and waits 15s (`DELIVER_CONFIRM_MS`, under the hub's 20s verdict wait), because on a
  disk- and swap-starved Mac the record has come 10s after the keys. An
  unconfirmed command fails and is dead-lettered with the user's words. Typing reports nothing on its own —
  text can sit unsent in the composer, or vanish, while the call that typed it succeeds.
- **A follow-up to a session still starting waits for its launch prompt** (`noteLaunch` at every launch,
  `awaitLaunched` before typing, 30s at most). Claude Code writes its session record before its input box
  takes keys, and words typed in between are dropped, leaving the composer empty. The transcript existing is
  not the sign on a resume, where it exists beforehand. A session launched with no prompt has no such sign
  and is typed into at once.
- **A follow-up to a session on a permission prompt is held, not typed.** The keys would go to the
  dialog and the Enter would answer it. The state comes from the session's record (`waiting` in
  `discover.js`); `awaitNotWaiting` wakes on that record changing and the words go in once the dialog is
  gone (Claude Code times its dialogs out at two minutes). Only a dialog still up after 5 minutes fails
  the command, as an error, so it reaches the ops responder. Follow-ups run outside `drain()`'s loop on a
  per-session chain, so a held one keeps its order and holds up nothing else.
- **Pictures** in a command's `payload.attachments` are fetched from the hub on the machine that owns
  the session and named in the prompt (`withAttachments`), for `follow_up`, `resume_session` and
  `open_session` alike, on both machines.

Launching is different: the prompt goes in a file the SHELL reads (`"$(cat …)"` on the Mac, `launch.sh`
on the Pi) and reaches claude as an argument, which is neither typed nor treated as a paste.

Three approaches for long text that look right and are not: chunking (`do script` appends a return, so
every chunk submits as its own message), System Events `keystroke` (types without a return, but needs
Accessibility permission a launchd daemon does not have), and `claude --resume <id> "$(cat …)"` in a
fresh tab (resume on a LIVE session starts a second process replaying the same transcript, so the
conversation forks into two copies with one id).

`orchestrator/src/transcripts.js` is shared by both machines. `readTail` reports the FINAL message of
a turn, identified by the transcript record whose `stop_reason` is `end_turn` — not "the last
assistant text", which mid-turn is a half-written thought. And only the text after the turn's last tool
call: text before one is narration, which `sessionWatch.js` streams as progress, and joined onto the
reply it would open every answer and reply notification with "Checking X first...". `working` is what separates them: a reply
is final only when `working` is false.

It reads only the last 512KB. These files reach tens of megabytes — one project directory here holds
31MB — and every tick would otherwise read all of it to learn the last few lines.

A closed session means the same thing on both machines: **`evicted` is parked and resumable** (a new
tab on the Mac, a new tmux session on the Pi), and `ended` means no transcript was ever bound, so
there is nothing to bring back.

The Pi resumes one of its own sessions **under the name it had**: same tmux name, same Remote Control
name, same row, flipped back to `resident`. The Remote Control name is the session's identity in the
Claude app, and a fresh one makes a reaped-and-resumed conversation show up there as a different
session. The Mac still opens a resume as a new row with a new name.

The Mac's `deskSessions.js` tick is still smaller than the Pi's: no memory admission. What it does do
each tick: bind each running row to its process (`pid`) and that process's current conversation,
close a row whose process has exited, adopt any process no row owns, publish the last completed turn
and the last turn boundary (`active_at`), mirror the tail, and run the idle reaper.

**The idle reaper (`idle.js`) parks every session running headless in tmux** once it has been idle 30
minutes (`IDLE_PARK_MS`), with its mirror complete and no Bash tool still running under it: a child whose command
line sources `shell-snapshots/snapshot-` (`hasCommand`). Any shell child is not the test, because Claude Code keeps
a `/bin/sh` wrapping `git fsmonitor--daemon` under every session, which would keep every one resident. Background
work (a Bash tool shell, a background shell or agent) holds a session only until it has been quiet
`BACKGROUND_HUNG_MS` (6 h, discover.js): past that the work is treated as hung and the session is parked with
an error. pi-desk's reaper on the Pi and Fly uses the same limit. Without it, an `until` loop waiting on a file
that nothing will ever write pins its session's ~300 MB on the Pi indefinitely. Parking
keeps the whole conversation, and a follow-up resumes it. A tmux session has no keyboard, so nothing marks one as
the user's: `touched_at` is not consulted for it, and is unreliable there anyway, because a resume this process
starts can show its process before its row and be adopted as a resume by hand.

A session on the Mac's screen (its parent is not the tmux server: `session_window` show, or one opened by hand)
is parked by the same rule unless it is the user's: opened there (`origin = adopted`) or typed into. The
transcript records a keyboard prompt and a pasted-in one identically, so the orchestrator fingerprints every
prompt it sends (`remote_inputs`, written BEFORE sending) and a human prompt matching none of them stamps
`touched_at`, which is never cleared. Remote Control input from the Claude app is indistinguishable from the
keyboard and counts as it. Ticks never overlap: parking takes seconds per session, and an
overlapping tick acting on rows read before the first wrote anything would park a session the first
had just found typed into.

## Tests

Run the suites before pushing (README § Tests says how; CI runs them on push). A change that alters
behaviour on purpose updates its tests in the same commit.

## Docs

`docs/ROUTING.md` is the routing contract. `ARCHITECTURE.md` covers the always-on machinery —
wake-free, speaker ID, feedback channels, settings. Each subdirectory has its own README.
