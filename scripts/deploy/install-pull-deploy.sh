#!/usr/bin/env bash
# install-pull-deploy.sh — one-time install of the pull-based deploy timer on
# the box (see docs/deploy/PULL-DEPLOY.md). Idempotent: safe to re-run after a
# later commit ships updated unit files or a fixed pull-deploy.sh.
#
# Deliberately narrow. It copies the unit files, reloads systemd, and enables
# the timer — nothing else. It never touches ufw, ssh, or tailscale: those are
# estate-managed and out of scope for a repo-shipped installer. It does not
# install the web unit either: that is infra/systemd/gatetest-web.service,
# placed by scripts/new-box/bootstrap.sh. (The blue/green template and proxy
# switch it used to install belonged to the retired box 161.)
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "install-pull-deploy: must run as root (sudo) — refusing." >&2
  exit 1
fi

APP_DIR="${GATETEST_APP_DIR:-/opt/gatetest}"
UNIT_DIR="$APP_DIR/scripts/deploy/systemd"
SERVICE="$UNIT_DIR/gatetest-pull-deploy.service"
ONFAILURE_SERVICE="$UNIT_DIR/gatetest-pull-deploy-onfailure.service"
TIMER="$UNIT_DIR/gatetest-pull-deploy.timer"
SCRIPT="$APP_DIR/scripts/deploy/pull-deploy.sh"
ONFAILURE_SCRIPT="$APP_DIR/scripts/deploy/pull-deploy-onfailure.sh"
RESTART_SCRIPT="$APP_DIR/scripts/deploy/blue-green-restart.sh"

for f in "$SERVICE" "$ONFAILURE_SERVICE" "$TIMER" "$SCRIPT" "$ONFAILURE_SCRIPT" "$RESTART_SCRIPT"; do
  if [ ! -f "$f" ]; then
    echo "install-pull-deploy: expected file not found: $f — run this from a checkout at GATETEST_APP_DIR (default /opt/gatetest)." >&2
    exit 1
  fi
done

chmod 755 "$SCRIPT" "$ONFAILURE_SCRIPT" "$RESTART_SCRIPT"
cp "$SERVICE" "$ONFAILURE_SERVICE" "$TIMER" /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now gatetest-pull-deploy.timer

echo "[install-pull-deploy] installed and enabled. Current state:"
systemctl list-timers gatetest-pull-deploy.timer
