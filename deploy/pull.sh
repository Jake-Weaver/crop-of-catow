#!/bin/sh
# Crop of Catow — VPS pull wrapper.
#
# Run by crop-of-catow-pull.service every minute, as bobweaver.
# Fast-forward pulls main; if (and only if) the pull touched server/,
# it (re)installs the ws dependency and restarts catow-ws. web/ changes
# need no restart — Caddy serves that directory straight from disk.
#
# Exits non-zero on any failure (diverged history, missing repo, etc.);
# the timer retries next minute. Never deletes anything.

set -eu
REPO=/opt/crop-of-catow

BEFORE=$(git -C "$REPO" rev-parse HEAD)
git -C "$REPO" pull -q --ff-only
AFTER=$(git -C "$REPO" rev-parse HEAD)

if [ "$BEFORE" = "$AFTER" ]; then
  exit 0
fi

# Nothing under server/ moved -> the running ws process is still current.
if git -C "$REPO" diff --quiet "$BEFORE" "$AFTER" -- server/; then
  exit 0
fi

# server/ changed: refresh the one dependency (ws) and restart the service.
npm install --prefix "$REPO/server" --no-audit --no-fund -q
# Needs the /etc/sudoers.d/catow-pull NOPASSWD rule (see the .service file).
sudo -n systemctl restart catow-ws.service
