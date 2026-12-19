# mcp-voice

A small MCP server, **`voice`**, for the voice system's live modes. It runs directly with `node` (no
build step). The tools are `src/server.js` (`createServer()`); `src/index.js` serves them over stdio
(the voice worker's copy) and `src/http.js` over HTTP (every session's, § Shared server).

## Tools

All four read or write Supabase `app_settings` (`src/routing.js`):

| tool | does |
|---|---|
| `get_routing` | reports that every turn runs on Opus with the full toolset, and whether always-on (`wakefree_enabled`) and voice-inject (`voice_inject_mode`) are on |
| `set_always_on` (`on`) | writes `wakefree_enabled` |
| `set_inject_mode` (`on`) | writes `voice_inject_mode` |
| `set_jaredbot` (`on`) | writes `jaredbot_enabled`, which messages-mcp's JaredBot reads before every decision |

A tool that fails answers `isError: true` with `Error: <message>`.

## Errors

It reports to the ops responder (health/responder) as machine `OPS_MACHINE`, else `fly` when
`FLY_APP_NAME` is set, else `mac` / `pi` by platform, service `voice-mcp`. Every tool failure is a
`console.error`, which the reporter sends. `src/ops_report.cjs` is a copy of the responder's
`report/report.js` (edit it there and run its `bin/sync-reporters.sh`). The shared HTTP server beats
every 60s while its own `/healthz` answers; the voice worker's stdio copy never beats, since it lives
only as long as the worker. The reporter writes only to stderr, because stdout is the stdio transport.

The stdio copy's stdout is a pipe to the Claude CLI that started it, which can exit while an answer is
still being written. `src/stdoutGone.js` treats `EPIPE` (or a destroyed stream) on stdout as that
session leaving: the occurrence `[voice-mcp] the session closed its pipe (EPIPE); shutting down` and
exit 0. Any other write failure is the error `[voice-mcp] writing to the session failed: …`. Without
the listener Node raises the write failure as an uncaught `Error: write EPIPE`.

## Environment

- `SUPABASE_URL` — `https://felyggqjjhltwokdfhop.supabase.co`
- `SUPABASE_KEY` — the `servers` secret key
- `OPS_TOKEN`, `OPS_URLS` — from the environment or `~/.config/ops/env`; on Fly the worker's secrets,
  which the MCP subprocess inherits

## Running

```bash
npm install
SUPABASE_URL=... SUPABASE_KEY=... node src/index.js   # stdio MCP server
node src/http.js                                      # the shared HTTP server, config from .env
node --test test/*.test.js                            # tests
```

## Shared server

Sessions do not start their own copy. `src/http.js` serves the tools over streamable HTTP on
`127.0.0.1:27195`, one long-running process per machine shared by every session, through
`src/httpServe.js`: a bearer token and a Host check, one MCP `Server` per connected session (handed
that session's `X-Hub-Session-Id` header, which this server does not need), `404` for a session the
process does not know so a client initializes again after a restart, and a sweep that closes a session
idle for 10 minutes with no open stream. data-layer's data MCP serves the same way.

Its config is `.env` here (gitignored, mode 600): `VOICE_MCP_TOKEN`, `SUPABASE_URL`, `SUPABASE_KEY`.

- Mac: launchd `com.jaredgantt.voice-mcp` from `launchd/` (copy it to `~/Library/LaunchAgents`, then
  `launchctl bootstrap gui/$(id -u)` it), log `~/Library/Logs/voice-mcp.log`. A code change reaches
  sessions on `launchctl kickstart -k gui/$(id -u)/com.jaredgantt.voice-mcp`.

## Registration

Every session, user scope in `~/.claude.json`:
`claude mcp add-json -s user voice '{"type":"http","url":"http://127.0.0.1:27195/mcp","headers":{"Authorization":"Bearer <VOICE_MCP_TOKEN>"}}'`.

The worker attaches its own stdio copy to every Claude run it spawns, from `VOICE_MCP_JS` (the worker's
`voice_worker/runners.py` writes the `--mcp-config` file). On Fly it is copied into the
`jared-voice-worker` image by `fly-worker/deploy.sh`.
