#!/usr/bin/env bash
# Put what every session reads on the rented Mac: claude-config shared/CLAUDE.md as ~/CLAUDE.md and rented/CLAUDE.md as
# ~/.claude/CLAUDE.md. Run by deploy.sh, and by the Pi's pull-repos when claude-config moves, since that Mac cannot fetch
# claude-config itself. Only those two folders are sent, never mac/, pi/ or fly/. claude-config's install.sh is not run
# there: it calls git, which opens an installer on that Mac's screen.
#   send-config.sh [claude-config checkout]
set -euo pipefail
repo=${1:-$HOME/repos/claude-config}
git -C "$repo" fetch -q origin main
git -C "$repo" archive origin/main shared rented | ssh -o BatchMode=yes -o ConnectTimeout=20 mac-rented 'set -e
  d=~/.local/claude-config; rm -rf $d.new; mkdir -p $d.new; tar x -C $d.new
  [ -s $d.new/shared/CLAUDE.md ] && [ -s $d.new/rented/CLAUDE.md ]
  rm -rf $d.old; [ ! -d $d ] || mv $d $d.old; mv $d.new $d; rm -rf $d.old
  ln -sfn $d/shared/CLAUDE.md ~/CLAUDE.md; ln -sfn $d/rented/CLAUDE.md ~/.claude/CLAUDE.md
  cat ~/CLAUDE.md ~/.claude/CLAUDE.md | wc -l'
