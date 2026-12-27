#!/usr/bin/env bash
# Send the committed host to the rented Mac and restart it. From any machine whose key that Mac takes.
#   deploy.sh          send, install packages, restart
#   deploy.sh stop     stop it and keep it stopped
set -euo pipefail
cd "$(dirname "$0")/.."
HOST=mac-rented
LABEL=com.jaredgantt.rented-desk
if [ "${1:-}" = stop ]; then
  ssh "$HOST" "launchctl bootout gui/\$(id -u)/$LABEL; rm -f ~/Library/LaunchAgents/$LABEL.plist"
  exit 0
fi
[ -z "$(git status --porcelain rented-desk orchestrator/src)" ] || { echo "commit first: only committed code is sent" >&2; exit 1; }
# Only the files it runs: that Mac is not ours alone.
git archive HEAD rented-desk orchestrator/package.json orchestrator/src/desksign.js orchestrator/src/route.js orchestrator/src/login.js orchestrator/src/heard.js orchestrator/src/ops_report.cjs |
  ssh "$HOST" 'set -e; d=~/.local/rented-desk; rm -rf $d.new; mkdir -p $d.new; tar x -C $d.new
    export PATH=$HOME/.local/node/bin:$PATH
    cd $d.new/rented-desk && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --silent
    rm -rf $d.old; [ ! -d $d ] || mv $d $d.old; mv $d.new $d; rm -rf $d.old
    p=~/Library/LaunchAgents/com.jaredgantt.rented-desk.plist
    cp $d/rented-desk/com.jaredgantt.rented-desk.plist $p
    launchctl bootout gui/$(id -u)/com.jaredgantt.rented-desk 2>/dev/null || true
    for i in 1 2 3 4 5 6 7 8 9 10; do launchctl bootstrap gui/$(id -u) $p 2>/dev/null && break; sleep 2; done
    sleep 8; launchctl print gui/$(id -u)/com.jaredgantt.rented-desk | grep -E "state =|pid ="; tail -3 ~/Library/Logs/rented-desk.log'
rented-desk/send-config.sh
