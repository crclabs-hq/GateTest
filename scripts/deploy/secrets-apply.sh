#!/usr/bin/env bash
# secrets-apply.sh — run by gatetest-secrets-apply.service (a .path unit
# watches /var/lib/gatetest/unit-env/platform.env). The admin secrets panel
# (docs/ops/secrets-panel.md) only WRITES that file; this is what makes the
# running site pick it up: an in-place restart of the web unit
# (blue-green-restart.sh, kept under its historical name), so the web process
# never restarts itself and never needs sudo.
#
# It takes pull-deploy's flock first (waiting up to 30 min), so a secrets
# apply and a deploy never restart the unit at the same time.
#
# Prints no environment and no value — only the outcome.
set -euo pipefail

APP_DIR="${GATETEST_APP_DIR:-/opt/gatetest}"
LOCK_FILE="${PULL_DEPLOY_LOCK:-/var/lock/gatetest-pull-deploy.lock}"

mkdir -p "$(dirname "$LOCK_FILE")"
exec 200>"$LOCK_FILE"
if ! flock -w 1800 200; then
  echo "[secrets-apply] another deploy held $LOCK_FILE for 30 min — not restarting; the next write of platform.env retries" >&2
  exit 1
fi

echo "[secrets-apply] platform.env changed — restarting the web unit in place"
# exec keeps fd 200 (the lock) open for the whole restart.
exec /bin/bash "$APP_DIR/scripts/deploy/blue-green-restart.sh"
