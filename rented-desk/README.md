# rented-desk: Claude sessions on the rented Mac

A session host for the rented Mac (`mac-rented`), beside pi-desk (Pi), the orchestrator (MacBook) and fly-desk (Fly). That
Mac belongs to a hosting company with admin on it, so this one is written as if anything there can be read and used against
the other machines. It runs sessions in **non-local-frame only**, and only when that machine is named.

**Off by default.** `app_settings.rented_desk` is the switch, kept in the database where that Mac cannot reach it:

| value | effect |
|---|---|
| `off` | no command for that machine can be written, and the host is given none |
| `test` | one written by hand runs; the start-session tools do not send any |
| `on` | the tools send work there when it is named |

    supabase db query --linked "update app_settings set value='on' where key='rented_desk'"    # in a data-layer checkout

Before the first `on`, redeploy the two Fly apps that carry a baked copy of data-layer (`fly-worker/deploy.sh`,
`fly-desk/deploy.sh`): an older copy does not offer the machine, and takes a session there for one on the Pi.

## What it holds

- **Supabase**: the `rented-desk` login (`~/.config/rented-desk/login.env`), whose whole reach is the functions of data-layer
  migration 00403: take commands addressed to that machine, answer them, publish its own sessions, beat, and add files to
  one bucket. A session can also read the frame's own login (`frame-mac`), as the picture jobs there do.
- **GitHub**: the read-only deploy key of non-local-frame that the nightly tests use (`~/.ssh/nightly_deploy`). GitHub does not
  protect branches of that private repo on its plan, so a key that could push could push `main`, which every frame
  runs. Commits come back as git bundles in the `rented-desk` bucket, taken by non-local-frame `bin/take-rented` on another machine.
- **Claude**: the login that Mac already has. It is the account's own, not one limited to this job.
- **No desk signing key.** It checks each command against the public halves in `orchestrator/src/desksign.js`; it cannot make one.

## How it works

`rented_desk_bell` (realtime) rings, the host claims, checks the signature, and runs it. One session is one `claude -p`
process speaking JSON lines (`claude.js`): follow-ups go in on stdin and a finished turn is an event. `host.js` has the
rules, with the database, claude and git passed in. A session idle for 30 minutes is parked and resumes from its
transcript. At most 3 run at once, and none starts under 25% free memory; a refusal for room is an ordinary answer, not an error.

Sessions run under `sandbox.sb`: they cannot write outside their checkout and caches, read another job's login or his messages
or contacts, signal another process, or send Apple events. The host's own git in a checkout runs under it too, because a
checkout's config can name programs. The sandbox protects that Mac's other jobs from a session; it does not protect a
session from the hosting company.

A session there has no Remote Control, no MCP servers, no attachments and only the built-in tools `claude.js` names, and its first reply is not posted into the hub
conversation (that takes a write to `voice_messages`). It never moves: its transcript is text that Mac wrote, and resuming it
elsewhere would run it with the other machine's access, so the database refuses that.

Errors go to the ops responder as `mac-rented` / `rented-desk`, which beats from the loop.

Supabase drops the bell's socket now and then (code 1006). The client library joins again by itself, usually within
seconds: the drop is an occurrence, and the log line `bell: back after N s` is its end. While it is down the host
claims every 30 s instead of every 5 minutes, so a command waits at most about that long.

Its beat is the `rented-desk` row of `worker_presence`, with `info.login_expires_at` as pi-desk's has it. Sessions read
`~/CLAUDE.md` and `~/.claude/CLAUDE.md`, which `send-config.sh` puts there from claude-config's `shared/` and `rented/` alone.

## Working on it

    npm test                 # the rules, claude's events, and the checkouts against real git
    ./deploy.sh              # send the committed code and restart it
    ./deploy.sh stop         # stop it and keep it stopped

Its LaunchAgent is `com.jaredgantt.rented-desk`, its log `~/Library/Logs/rented-desk.log`, its checkouts `~/rented-desk/sessions`.
It has to be a LaunchAgent: Claude's login there is in the login keychain, which a process started over SSH cannot read.
