# voice-orchestrator

Mac daemon for the **Voice → Claude → Pi-wall** system. It watches a Supabase
"focus" row and makes the Pi/TV show either the lightweight **hub** session or a
real Mac `claude` session piped into a web terminal (xterm.js on the Pi). It also
publishes the list of focusable sessions.

```
voice_focus(id=1).focus ──realtime──▶ orchestrator   (60s poll = backstop; 10s while the socket is down)
   = 'hub'        → kill pty, re-open the desk Terminal tab, terminal_url = null
   = <session id> → close that desk tab, spawn `claude --resume <id>` in a pty,
                    terminal_url = wss://TERM_BASE/term

ws client      ──ws /term  (X-Token)──▶ active pty (bytes both ways, resizable)
caller         ──POST /inject (X-Token)── inject text (+optional Enter) into pty
```

## Run

```sh
npm install            # builds node-pty (native)
SUPABASE_KEY=<service_role> node src/server.js
```

Or install the sample launchd agent (parent does this):

```sh
cp com.jaredgantt.voice-orchestrator.plist ~/Library/LaunchAgents/
# edit SUPABASE_KEY in the plist first
launchctl load ~/Library/LaunchAgents/com.jaredgantt.voice-orchestrator.plist
```

The repo copy has `FILL_IN` for `TERM_BASE`, `ORCH_TOKEN` and `HUB_TOKEN`. The real values exist only
in the installed plist, so copying the repo plist over it again breaks every authed call. launchd
keeps the environment it read at bootstrap: after editing `EnvironmentVariables`, `launchctl bootout`
then `bootstrap`. A `kickstart -k` or a crash-restart runs with the old values.

## Config (env, with defaults)

| Var               | Default                                            |
| ----------------- | -------------------------------------------------- |
| `SUPABASE_URL`    | `https://felyggqjjhltwokdfhop.supabase.co`         |
| `SUPABASE_KEY`    | _(empty — must set; service_role key)_             |
| `PORT`            | `7682`                                             |
| `TERM_BASE`       | _(empty: must set)_ `wss://<the Mac's tailnet FQDN>`, the base of the advertised `terminal_url` |
| `ORCH_TOKEN`      | _(empty: must set; the orchestrator refuses to start without it)_ |
| `CLAUDE_BIN`      | `/Users/jaredgantt/.local/bin/claude`              |
| `FOCUS_POLL_MS`   | `10000` (realtime backstop; 60s while it's healthy) |
| `REGISTRY_POLL_MS`| `15000`                                            |
| `REPO_ROOTS`      | `~/repos` (':'-separated)                          |
| `REPO_POLL_MS`    | `60000`                                            |
| `COMMAND_POLL_MS` | `30000` (realtime backstop)                        |
| `COMMAND_TTL_S`   | `120`                                              |
| `PRESENCE_MS`     | `30000`                                            |
| `PRESENCE_FAIL_EXIT_MS` | `300000` — presence failing this long SIGKILLs the process for launchd to restart (`process.exit` can hang there) |
| `HUB_URL`         | `https://jared-status-hub.fly.dev`                 |
| `HUB_TOKEN`       | _(empty: must set)_ the hub's kiosk token, for live session activity → the wall |
| `PTY_COLS`/`PTY_ROWS` | `200` / `50`                                   |
| `REGISTRY_LIMIT`  | `5`                                                |

## A wrong cached DNS answer (`src/dnsheal.js`)

After a wake the Mac's resolver can keep answering "no such name" for one host (Supabase's) while the DNS
servers and every other name are fine; restarting a process does not clear it. When a presence beat fails with
`ENOTFOUND` and the servers, asked directly, do know the name, Tailscale's DNS is turned off and on again,
which makes macOS drop its cache without a password. Repaired is the occurrence `[dns] cleared a wrong
cached …`; not repaired is an error, tried again after 5 minutes. Only Supabase's name is checked, but the
reset clears every name. By hand: `/Applications/Tailscale.app/Contents/MacOS/Tailscale set
--accept-dns=false`, then `=true`.

## Connections to Fly that carry nothing (`src/post.js`)

A new connection from the Mac to a Fly host sometimes opens in about 0.11 s and then hangs in the TLS handshake for about
12 s. macOS sends its first packet again when no answer has come within about 97 ms, which a short Wi-Fi delay is
enough for. Fly's edge sometimes answers the two copies as two separate connections (two SYN-ACKs with different sequence
numbers for one port) and ignores what the Mac sends until it gives the second one up. Seen in a packet capture on
2026-12-31: 5 of 1,652 connections, and 9 of 263 in a worse minute, while the Pi on the same network had none of 546 (Linux
waits 1 s before sending again). ECN on or off makes no difference.

So a request to Fly that has to land within seconds must not depend on one new connection. `/live` keeps its connection
open and tries a second one after 1.5 s. Anything else on the Mac that opens a connection per request to a Fly host can
still lose 12 s to this now and then.

## A process that cannot reach any host by name (`src/stuck.js`)

The orchestrator can stop connecting to every host by name while a literal IP still answers it and every other
process on the Mac connects at once. Only a restart clears it. Why Node gets there is not known. Seen once with
its threads sampled (2026-12-30, Node 22.13.0): all four libuv workers idle, no socket being opened, and
requests ending at undici's own 10 s limit, which fits a name lookup that never returns.

After three `/live` beats in a row fail while the internet answers, a fresh `curl` tries the same host. If it gets
through, this process is the one at fault: it times each step by itself (system lookup, DNS server, file read,
connect), samples its threads to `~/Library/Logs/voice-orchestrator.stuck.sample.txt`, leaves a note in
`~/.local/state/voice-orchestrator/stuck.json` and kills itself for launchd to restart. The new process reports the
note as the occurrence `[stuck] … ; restarted`. Stuck again within 10 minutes is an error and no restart; the
5-minute presence limit (`PRESENCE_FAIL_EXIT_MS`) stands behind it, and leaves the same note.

## HTTP / WS contract

Server binds `0.0.0.0:PORT` so the Pi can reach it over LAN/Tailscale.
**Every request requires the token in an `X-Token` header** (`src/auth.js`). A token in the query string
is not read: URLs end up in logs and in the `voice_focus` row. Missing/wrong token → `401`. A browser
WebSocket cannot set that header, so `/term` is for header-capable clients only (Node `ws`, `websocat`).

- `GET /term` (websocket) — pipes the **current active pty** ↔ client bytes.
  If there's no active pty the socket stays open and gets a one-line notice.
  Client → server control frame: JSON `{"type":"resize","cols":N,"rows":N}`;
  any other message is treated as raw keystroke bytes.
- `POST /inject` — body JSON `{ "text": "...", "submit": true|false }`. Writes
  `text` to the active pty; if `submit` is true, also writes `\r`. `409` if no
  active pty; `400` on bad/missing body.
- `GET /health` — `{ ok: true, active: <bool> }`.

## Focus behavior (the AppleScript bits)

**focus = a session id**
1. Find the desk tab: `lsof <projects>/*/<id>.jsonl` → pid → controlling tty
   (`ps -o tty= -p <pid>`, prefixed with `/dev/`). Enumerate Terminal tabs via
   AppleScript and **close only the tab whose `tty` matches**. If no live tab is
   found (Claude Code appends-and-closes its transcript, so a holder may not
   exist at that instant), the close is **skipped** — never guesses.
2. Spawn a `node-pty` running `claude --resume <id>` with cwd =
   `voice_focus.session_cwd` (fallback: the `cwd` recorded inside the session
   file). It replaces/kills any previous active pty and streams to `/term`
   clients (default 200×50, resizable).
3. PATCH `voice_focus` id=1: `terminal_url = <TERM_BASE>/term` (no token in it).

**focus = 'hub'**
1. Kill the active pty.
2. **Re-open the desk tab right where it was** for the session that *was*
   focused (tracked as `lastFocused {id, cwd}`): if Terminal is running with a
   window, Cmd-T a new tab into the front window (System Events keystroke) and
   `do script "cd <cwd>; claude --resume <id>"` in the new tab — only after
   checking Terminal was frontmost for the keystroke, the selected tab is a new
   tty, and it is idle. Without those checks a Cmd-T that missed leaves a running
   session selected, and the launch line lands in that session's input as an
   unsent paste; any check failing takes the new-window path. If Terminal has
   no window/isn't running, launch it and run there. The launchd daemon has no
   Accessibility grant, so the keystroke fails and this falls back to a new
   window (`applescript.js` `runInNewTerminal`). Every launch (this, a dispatch,
   a resume, a move from the Pi, Codex) is checked once 30s later: the tty it was
   typed into must be running a process carrying that launch's marker (its Remote
   Control name, else its resume id), and `[launch] … did not start` goes to the
   ops responder as an error when it is not (`checkLaunch`). A dispatched session
   seen coming up on that tty (`awaitSessionOn` → `noteStarted`), or a resumed or
   moved one whose first turn the transcript watch sees (`watchLaunched` →
   `noteStarted`), counts as started even if it has finished and exited before the
   check runs.
3. PATCH `voice_focus` id=1: `terminal_url = null`.

## Session registry

Every `REGISTRY_POLL_MS`, scan `~/.claude/projects/*/*.jsonl`, take the **5 most
recent by mtime**, extract the latest `aiTitle` (→ `title`) and `cwd` plus the
project dir, and UPSERT into `voice_sessions` (PK `id`, `on_conflict=id`,
`Prefer: resolution=merge-duplicates`): `{id, title, cwd, project, last_active}`.
Rows no longer in the top-5 are DELETEd so the table always equals the current 5.
Each transcript is read through once per process and after that only from where the last look ended
(`sessions.js` `metaOf`), in 4 MB pieces (`transcripts.js` `linesFrom`, which the idle reaper uses too). A
transcript can pass 512 MB, the most one Node string holds, so reading one whole into a string fails with
`Invalid string length`; read a transcript with `linesFrom` or from its tail.
An id found under two project directories (a conversation resumed in another working directory) is one
row, from its newest file: Postgres refuses an upsert that holds the same id twice. A test that writes
transcripts imports `test/tmpProjects.js` first, or they land in the directory this scan reads.

## Security

The server is **token-gated** on every HTTP and WS request and is intended for
**LAN / Tailscale only** — do not expose `PORT` to the public internet. The
token grants full keystroke injection into a live `claude` session and a raw
terminal pipe, so treat it like a credential. `SUPABASE_KEY` is the
**service_role** key (bypasses RLS) — keep it in the environment / plist, never
commit it.

## Files

- `src/server.js` — HTTP + WS server, auth, boots the loops.
- `src/focus.js` — focus watcher / reconciler.
- `src/agentWatch.js` — a session's agents, from their transcripts to the hub (status-hub `docs/SESSIONS.md` § Agents); started and stopped with its session's watch in `src/sessionWatch.js`, so pi-desk and Fly run it too.
- `src/pty.js` — single active-pty manager + client fan-out.
- `src/applescript.js` — lsof→tty, Terminal tab enumerate/close/reopen.
- `src/tmux.js` — a session launched or resumed in the background runs in a tmux session (`tmux -S ~/.local/state/voice-orchestrator/desk.sock`, config `tmux.conf`); one shown runs straight in a Terminal window, and `show_session` moves a session between the two by resuming it on the other side.
- `src/sessions.js` — session-file parsing + registry scan (pure helpers + FS).
- `src/registry.js` — registry publish loop.
- `src/repos.js` — the `~/repos` scan that publishes the `repos` table.
- `src/commands.js` — the `desk_commands` consumer: opens a Terminal in a project.
- `src/trust.js` — pre-accepts the workspace-trust prompt (shared with `pi-desk`).
- `src/realtime.js` — the self-healing Supabase subscription (shared with `pi-desk`).
- `src/supabase.js` — PostgREST helpers (get/patch focus, upsert/prune sessions).
- `src/config.js` — env config.
- `com.jaredgantt.voice-orchestrator.plist` — sample launchd agent.
```
