#!/usr/bin/env bash
# Boot the Fly session machine: home on the volume, every CLI signed in from secrets, the same config
# the Mac and the Pi read, then the session host (pi-desk with DESK_MACHINE=fly) in the foreground.
set -uo pipefail
mkdir -p "$HOME/.claude" "$REPO_ROOT"
# Trimmed BEFORE tee opens it: replacing the file afterwards leaves tee writing to the unlinked one.
tail -n 20000 /data/desk.log > /data/desk.log.tmp 2>/dev/null && mv /data/desk.log.tmp /data/desk.log
exec > >(tee -a /data/desk.log) 2>&1

# git over HTTPS through gh's credential helper (GH_TOKEN), committing as the owner (GIT_USER_NAME /
# GIT_USER_EMAIL), as on the other machines.
gh auth setup-git
if [ -n "${GIT_USER_NAME:-}" ] && [ -n "${GIT_USER_EMAIL:-}" ]; then
  git config --global user.name "$GIT_USER_NAME"
  git config --global user.email "$GIT_USER_EMAIL"
else
  echo "ERROR: GIT_USER_NAME / GIT_USER_EMAIL unset; sessions here cannot commit" >&2
fi
git config --global pull.ff only

# The shared CLAUDE.md, this machine's own, its settings and the skills — linked by the repo's installer.
if [ -d "$REPO_ROOT/claude-config/.git" ]; then git -C "$REPO_ROOT/claude-config" pull -q --ff-only || true
else gh repo clone JJGantt/claude-config "$REPO_ROOT/claude-config" -- -q; fi
"$REPO_ROOT/claude-config/install.sh" >/dev/null

# ~/.claude.json: onboarding done (a fresh interactive claude otherwise opens on a theme picker nobody
# can answer) and the MCP servers, with their credentials from secrets. Rewritten every boot so a
# changed secret takes effect; everything else Claude Code keeps in the file is preserved.
node - <<'JS'
const fs = require('fs'), f = `${process.env.HOME}/.claude.json`;
let c = {}; try { c = JSON.parse(fs.readFileSync(f, 'utf8')); } catch {}
const env = (...ks) => Object.fromEntries(ks.filter((k) => process.env[k]).map((k) => [k, process.env[k]]));
const DATA_KEYS = ['SUPABASE_URL', 'SUPABASE_KEY', 'APPLE_MUSIC_KEY_ID', 'APPLE_MUSIC_TEAM_ID', 'APPLE_MUSIC_PRIVATE_KEY',
  'APPLE_MUSIC_USER_TOKEN', 'LASTFM_API_KEY', 'MAPS_KEY_ID', 'MAPS_TEAM_ID', 'MAPS_PRIVATE_KEY', 'SWITCHBOT_TOKEN',
  'SWITCHBOT_SECRET', 'YOUTUBE_CLIENT_ID', 'YOUTUBE_CLIENT_SECRET', 'YOUTUBE_REFRESH_TOKEN', 'MEROSS_USERID', 'MEROSS_KEY',
  'MEROSS_MQTT_DOMAIN', 'MEROSS_THERMOSTAT_UUID'];
c.hasCompletedOnboarding = true;
c.mcpServers = {
  data: { type: 'stdio', command: 'node', args: ['/app/data-layer/dist/mcp.js'], env: env(...DATA_KEYS), alwaysLoad: true },
  'govee-lights': { type: 'stdio', command: 'python3', args: ['/app/govee-mcp/govee_mcp.py'], env: env('GOVEE_API_KEY', 'SUPABASE_URL', 'SUPABASE_KEY') },
  gmail: { type: 'stdio', command: '/opt/gmail-venv/bin/python', args: ['/app/gmail-mcp/gmail_mcp.py'],
           env: env('GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN') },
};
fs.writeFileSync(f, JSON.stringify(c, null, 2));
JS

# Codex's config: the same MCP servers, each with its tools approved (a Codex session runs with approvals
# off, which refuses any MCP tool without it). Rewritten every boot like ~/.claude.json; the login
# (auth.json) beside it is left alone.
mkdir -p "$CODEX_HOME"
node - <<'JS' > "$CODEX_HOME/config.toml"
const env = (...ks) => '{ ' + ks.filter((k) => process.env[k]).map((k) => `${k} = ${JSON.stringify(process.env[k])}`).join(', ') + ' }';
const srv = (name, command, args, e) => `[mcp_servers.${name}]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(args)}\n`
  + `env = ${e}\ndefault_tools_approval_mode = "approve"\n`;
const DATA_KEYS = ['SUPABASE_URL', 'SUPABASE_KEY', 'APPLE_MUSIC_KEY_ID', 'APPLE_MUSIC_TEAM_ID', 'APPLE_MUSIC_PRIVATE_KEY',
  'APPLE_MUSIC_USER_TOKEN', 'LASTFM_API_KEY', 'MAPS_KEY_ID', 'MAPS_TEAM_ID', 'MAPS_PRIVATE_KEY', 'SWITCHBOT_TOKEN',
  'SWITCHBOT_SECRET', 'YOUTUBE_CLIENT_ID', 'YOUTUBE_CLIENT_SECRET', 'YOUTUBE_REFRESH_TOKEN', 'MEROSS_USERID', 'MEROSS_KEY',
  'MEROSS_MQTT_DOMAIN', 'MEROSS_THERMOSTAT_UUID'];
process.stdout.write([
  'approval_policy = "never"', 'sandbox_mode = "danger-full-access"', 'check_for_update_on_startup = false', '',
  srv('data', 'node', ['/app/data-layer/dist/mcp.js'], env(...DATA_KEYS)),
  srv('govee-lights', 'python3', ['/app/govee-mcp/govee_mcp.py'], env('GOVEE_API_KEY', 'SUPABASE_URL', 'SUPABASE_KEY')),
  srv('gmail', '/opt/gmail-venv/bin/python', ['/app/gmail-mcp/gmail_mcp.py'], env('GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'GOOGLE_REFRESH_TOKEN')),
].join('\n'));
JS
chmod 600 "$CODEX_HOME/config.toml"

# Download caches live on the root filesystem, never the 10GB volume: npm's and pip's grew to 3.3GB there
# and filled it, after which a Claude Code update had no room to unpack. They are rebuilt on demand.
echo "cache=/tmp/npm-cache" > "$HOME/.npmrc"
mkdir -p "$HOME/.config/pip" && printf '[global]\ncache-dir = /tmp/pip-cache\n' > "$HOME/.config/pip/pip.conf"
rm -rf "$HOME/.npm/_cacache" "$HOME/.cache/pip" "$HOME/.cache/node-gyp"
# A full volume stops transcripts, checkouts and updates alike; under 1GB free (about three Claude Code
# installs) is reported at boot, with what holds the space.
free_kb=$(df -Pk /data | awk 'NR==2{print $4}')
if [ "$free_kb" -lt 1048576 ]; then
  msg="[disk] /data volume has $((free_kb / 1024)) MB free: $(du -xsh /data/home/* /data/home/.[!.]* /data/claude-code 2>/dev/null | sort -h | tail -5 | awk '{printf "%s %s; ", $2, $1}')"
  echo "ERROR: $msg" >&2
  OPS_MACHINE=fly OPS_SERVICE=fly-desk node -e \
    "require('/app/host/orchestrator/src/ops_report.cjs').report(process.argv[1]).then(() => process.exit(0))" "$msg" || true
fi

# Claude Code: the newest version already on the volume now, before any session can launch, and the
# newest release fetched behind it. Its own auto-updater is off (update-claude.sh says why).
/app/update-claude.sh link
/app/update-claude.sh fetch &

cd /app/host/pi-desk && exec node index.js
