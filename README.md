# voice-pipeline

ESP32 mic → Fly backend → wake word → Groq transcription. The pipeline ends at a
**transcript string**; wiring that transcript into the rest of the system happens at
the handoff seam (`handle_transcript()` in `server/voice_server/lifecycle.py`).

```
ESP32 (I2S mic) ──wss://jared-voice.fly.dev/ws/audio──▶  Fly: jared-voice
  continuous 16kHz/16-bit/mono PCM                         ├─ openWakeWord  (wake detect)
                                                           ├─ capture utterance (silence endpoint)
                                                           └─ Groq whisper-large-v3-turbo
                                                                └─ handle_transcript(text)  ◀── HANDOFF
```

## server/ (Fly app `jared-voice`)
- WebSocket server, openWakeWord, Groq STT. Always-on 2GB machine.
- Config via env: `GROQ_API_KEY` (secret), `WAKE_MODEL` (default `hey_rhasspy`),
  `WAKE_THRESHOLD`, `GROQ_MODEL`, `SUPABASE_URL` + `SUPABASE_SERVICE_KEY` (where
  transcripts enqueue), `LED_TOKEN`, `VERIFY_TOKEN`, `VOICE_DEVICE_TOKEN` (see Auth below).
- Deploy: `./assemble.sh && flyctl deploy --now -a jared-voice`, from `server/`. The assemble step
  is not optional — the Govee sync script is copied in from the govee-mcp checkout (`CLAUDE.md`). Set
  the key: `fly secrets set GROQ_API_KEY=...`.
- The same image also runs the Govee inventory sync (`entrypoint.sh`). The voice worker is not here;
  it is its own app, below.

### Layout
`server.py` is the entry point (logging, the ops reporter, `main()`); the rest is the `voice_server`
package. Mutable state lives in one object per module that owns it (`esp.link`, `led.state`,
`modes.state`, `voiceid.state`, `enroll.state`); per-capture state is local to `session.connection()`.

| module | owns |
|---|---|
| `config` | environment configuration, read once |
| `auth` | header token checks for the routes and the device socket |
| `db` | Supabase REST URLs, service-key headers, the `app_settings` read |
| `session` | one ESP socket: the frame loop and the capture state machine |
| `wake` | the per-connection openWakeWord model |
| `voiceid` | ECAPA, the shared voiceprint, verify and back-fill |
| `enroll` | voiceprint enrollment from the ESP mic |
| `transcribe` | Groq Whisper (with retry and OpenAI fallback) and the second reading |
| `lifecycle` | the command's `voice_requests` row and the handoff seam |
| `led` | the LED's precedence state machine and its realtime inputs |
| `modes` | mute, inject, ESP off, wake-free, the governor brake |
| `settings_sync` | the realtime subscription and its backstop poll |
| `presence` | this ESP's `voice_presence` row: liveness beacon and "heard the speaker" |
| `esp` | the live device socket, its drop and offline reporting, and the device's own health (crash resets, mic read failures, flat audio) |
| `routes` | the HTTP control routes and `/verify` |
| `audio`, `tasks` | PCM helpers; held fire-and-forget tasks |

Nothing blocking runs on the event loop: it carries the ESP's audio, so a synchronous HTTP call, model
load or ECAPA encode there stalls the stream. Those go through `asyncio.to_thread` (or an async client).

## fly-worker/ (Fly app `jared-voice-worker`)
- The voice worker (`worker/worker.py`, `WORKER_ID=fly`) alone on a `shared-cpu-1x` 2GB machine in
  `iad`. It claims first (`WORKER_PRIORITY=fly,pi,mac`); the Pi, then the Mac, are fallbacks
  (`docs/WORKER-PLACEMENT.md` has the measurements behind that order).
- A 1GB volume `worker_data` at `/data` holds Claude's run transcripts (`CLAUDE_CONFIG_DIR=/data/claude`,
  pruned after 7 days), the worker's state (`STATE_DIR=/data/voice-worker`) and `/data/worker.log`
  (everything the machine prints, trimmed daily to 50,000 lines).
- `entrypoint.sh` restarts the worker whenever it exits, passes Fly's stop signal on to it, and
  updates Claude Code daily.
- Deploy: `fly-worker/deploy.sh`, which assembles the build context from the checkouts and bakes in
  the newest Claude Code. It builds and pushes first, then waits (up to 5 minutes) until no request is
  claimed by `fly` before swapping the machine, because a turn running at the swap is orphaned and
  never answered. After the swap it starts any machine left stopped and exits non-zero unless the
  `fly` heartbeat in `worker_presence` is newer than the swap. Secrets: `SUPABASE_URL`, `SUPABASE_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`,
  `GOVEE_API_KEY`, `LED_TOKEN`.
- It is a separate app from `jared-voice` because, sharing one, a deploy of either restarts both and
  the worker shares a CPU with transcription.

### The handoff seam
`lifecycle.handle_transcript(text)` logs the transcript and, if `SUPABASE_URL` and
`SUPABASE_SERVICE_KEY` are set, enqueues it into the Supabase `voice_requests` table
(normally by PATCHing the row opened at capture-accept to `pending`, else an `INSERT`).
Anon has no INSERT on `voice_requests`: a pending row is run by the worker as the owner with
every tool, so only server-side holders of the service key may write one. Downstream consumers read off that
queue. It's best-effort and never raises.

### Auth
Every HTTP control route requires a token in an `X-Token` header (or `Authorization: Bearer`), never
the query string, which lands in proxy logs: `/led-*`, `/enroll-*`, `/capture-*` and `/wakefree-*`
take `LED_TOKEN` (the workers and the Mac listener hold it), `/verify` takes `VERIFY_TOKEN` (the hub
holds it). The server refuses to start without both, or without
`SUPABASE_SERVICE_KEY`.

The ws handshake must present `VOICE_DEVICE_TOKEN` in an `X-Device-Token` header (or
`Authorization: Bearer ...`), or it is closed (1008); the server refuses to start without the secret
set, so the socket is never open by default. The ESP is the only client of the socket. Its firmware
sends `DEVICE_TOKEN` from the gitignored `config.h`, which must equal the Fly secret: flash it with
`firmware/bin/enable-device-token.sh`, which sets the secret from `config.h`, flashes, and waits for
the server to accept the ESP. Firmware flashed before the token existed cannot connect at all.

## firmware/ (ESP32, PlatformIO)
- Copy `src/config.h.example` → `src/config.h`, fill WiFi + server + I2S mic pins and `DEVICE_TOKEN`
  (must equal `VOICE_DEVICE_TOKEN` on `jared-voice`; see Auth above).
- Build/flash: `~/.platformio/penv/bin/pio run -t upload` from `firmware/`.
- It's a dumb pump: reads the I2S mic and streams PCM continuously. No on-device logic beyond
  reporting its own health as text on the socket, which `server/voice_server/esp.py` raises:
  - `HELLO boot=… reset=… uptime=… rssi=… ssid=… fw=…` on every connect. `boot=1` marks the first
    connect after a reset; a reset reason other than `poweron`, `ext`, `sw` or `deepsleep` (a panic,
    a watchdog, a brownout) is then an error.
  - `MIC i2s_read err=… bytes=… count=…` when a read fails (the first at once, then at most one a
    minute), and `MIC i2s setup err=…` on connect when the driver did not install.
  - A mic that is dead, unwired or zeroed still streams, so the server also checks the audio: 10 s of
    frames with every sample equal is an error. That check works with any firmware.
- No OTA: flashing is over USB to the machine running `pio`. Bump `FW_VERSION` in `main.cpp` with
  every flash that changes behaviour, so `HELLO` shows what is running.

## Where the rest of it is documented

- `CLAUDE.md` — what to know before editing: the build context under `server/`, the API-key trap,
  what is dead.
- `docs/ROUTING.md` — the path from a transcript to an action: the one Opus route, what every turn
  is told, and how sends are fenced per mic.
- `ARCHITECTURE.md` — the always-on machinery: workers and failover, wake-free capture, speaker ID,
  the feedback channels, and the `app_settings` catalog.
- Per-directory READMEs in `worker/`, `orchestrator/`, `mcp-voice/`, `voice-id/`.

## Tests

The worker (`worker/tests`: claiming, failover, dedupe, signing, the press gate, the warm client's recycle, the
governor, outbound calls), the voice server (`server/tests`: token auth, settings, the capture state machine), the
Mac's session host (`orchestrator/test`: the command queue, the reconcile tick, fencing, the idle reaper,
transcripts, the mirror), and the modules `pi-desk` is built from (`pi-desk/test`). They
stub only outside services (Supabase, Claude, Groq). From the repo root:

    python3.11 -m venv .venv-test
    .venv-test/bin/pip install -r worker/requirements-test.txt -r server/requirements.txt
    .venv-test/bin/python -m pytest worker/tests server/tests
    (cd orchestrator && npm test)
    node --experimental-detect-module --test pi-desk/test/*.test.js

`server/requirements.txt` installs about 5 GB (plus about 3 GB of pip cache), which fills the Fly
session machine's 10 GB volume and every session on it with it. There, for a worker-only change,
install `worker/requirements-test.txt` and `worker/requirements.txt` with `--no-cache-dir` (about
450 MB) and run `worker/tests` alone; CI runs the server suite.

Run them before pushing; `.github/workflows/tests.yml` runs them again on every push to main.
