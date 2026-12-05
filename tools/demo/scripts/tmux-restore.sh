#!/usr/bin/env bash
# Opens the backup-restore demo in tmux for recording: the story on the left,
# and each watcher's own log on the right, so every snapshot is visibly
# stored by a separate process.
#
#   npm run demo:restore:tmux          # pauses for Enter between beats
#   npm run demo:restore:tmux -- --auto
#
# Needs tmux. Leave with Ctrl-b d, or `tmux kill-session -t restore-demo`.
set -euo pipefail
cd "$(dirname "$0")/../../.."
session=restore-demo
out=demo-out/restore
# One readable line per witness log entry: the time and the message.
pretty='sed -u -E "s/.*\"ts\":\"[0-9-]+T([0-9:]+)\.[0-9]+Z\".*\"msg\":\"([^\"]*)\".*/\1  \2/; s/did=did:plc:[a-z0-9]+/did=…/"'
follow() { echo "tail -n0 -F $out/$1.log 2>/dev/null | $pretty"; }

tmux kill-session -t "$session" 2>/dev/null || true
tmux new-session -d -s "$session" -x 220 -y 60 \
  "bash -c 'npm run -s demo:restore -- $*; echo; read -r -p \"Done. Press Enter to close.\" _'"
tmux split-window -h -t "$session" -l 45% \
  "printf 'Venue (Compose witness)\n'; while true; do docker logs -f --since 2s trustlab-witness-1 2>&1 | grep --line-buffered '\"msg\"' | $pretty; sleep 1; done"
tmux split-window -v -t "$session:0.1" "printf 'Marketplace\n'; $(follow marketplace)"
tmux split-window -v -t "$session:0.2" "printf \"Fan's phone\n\"; $(follow fan-s-phone)"
tmux split-window -v -t "$session:0.3" "printf 'Late watcher (starts after the restore)\n'; $(follow late-watcher)"
tmux select-pane -t "$session:0.0"
if [ -t 1 ]; then
  tmux attach -t "$session"
else
  echo "Started tmux session $session; attach with: tmux attach -t $session"
fi
