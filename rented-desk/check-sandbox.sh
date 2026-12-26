#!/bin/bash
# What sandbox.sb really allows, tried on the rented Mac itself: ssh mac-rented bash < check-sandbox.sh
# Writes only probe files it removes. Exits 1 when anything answers differently from what is written here.
SB=${SB:-$HOME/.local/rented-desk/rented-desk/sandbox.sb}
GIT=$HOME/.local/nightly/tools/bin/git
host=$(pgrep -f "node index.js" | head -1)
bad=0
try() { # <allowed|refused> <what> <command...>
  local want=$1 what=$2 got; shift 2
  if /usr/bin/sandbox-exec -D "HOME=$HOME" -f "$SB" "$@" >/dev/null 2>&1; then got=allowed; else got=refused; fi
  [ "$got" = "$want" ] || { bad=1; what="$what   <-- WRONG"; }
  printf '%-8s %s\n' "$got" "$what"
}
mkdir -p ~/rented-desk/sessions
try allowed "run anything" /bin/echo
try allowed "read the frame login" /bin/cat ~/.config/non-local-frame/frame-mac.env
try allowed "write in a checkout" /usr/bin/touch ~/rented-desk/sessions/.probe
try allowed "write a transcript" /usr/bin/touch ~/.claude/projects/.probe
try allowed "the installed git" "$GIT" --version
try allowed "stop its own child" /bin/bash -c 'sleep 30 & kill $!'
for p in .config/rented-desk/login.env .config/ops/env .config/texts .config/chatdb .config/non-local-frame/our-keys Library/Messages .codex; do
  [ -e ~/"$p" ] || { echo "missing  $p"; bad=1; }
  try refused "read ~/$p" /bin/ls ~/"$p"
done
for p in .local/share/non-local-frame/watcher-release repos/non-local-frame repos/messages-mcp .claude Library/LaunchAgents .ssh .local/rented-desk .local/nightly rented-desk ""; do
  try refused "write in ~/$p" /usr/bin/touch ~/"$p/.probe"
  rm -f ~/"$p/.probe"
done
try refused "add to ~/.claude.json" /bin/bash -c 'printf "" >> ~/.claude.json'
try refused "launchctl" /bin/launchctl list
try refused "signal the host" /bin/kill -0 "$host"
try refused "Apple's stand-in git" /usr/bin/git --version
rm -f ~/rented-desk/sessions/.probe ~/.claude/projects/.probe
exit $bad
