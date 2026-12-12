#!/usr/bin/env bash
# Install and enable the two timers an existing box can be missing, idempotently (root).
#
# Measured 2026-12-12: gatetest-estate-sweep.timer and gatetest-patch-floors.timer were
# inactive on gatetest-1. bootstrap.sh copies their units but never enabled them, and the
# unprivileged deploy user cannot (infra/polkit/50-gatetest-restart-web.rules allows only
# gatetest-web.service; sync-units.sh syncs only the web unit). So the one command is:
#
#   sudo bash /opt/gatetest/scripts/audit/enable-timers.sh
#
# Also installs the audit unit and timer from the checkout, and enables the audit timer.
# Safe to re-run: files are copied only when they differ, enabling an enabled timer is a
# no-op. Test seams: GATETEST_APP_DIR, ENABLE_TIMERS_DIR, ENABLE_TIMERS_SYSTEMCTL,
# ENABLE_TIMERS_ALLOW_NONROOT=1.
set -euo pipefail

APP_DIR="${GATETEST_APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
SD="${ENABLE_TIMERS_DIR:-/etc/systemd/system}"
SYSTEMCTL="${ENABLE_TIMERS_SYSTEMCTL:-systemctl}"

if [ "$(id -u)" != "0" ] && [ "${ENABLE_TIMERS_ALLOW_NONROOT:-0}" != "1" ]; then
  echo "[timers] NOT CHECKED: only root may install or enable units; run: sudo bash $APP_DIR/scripts/audit/enable-timers.sh" >&2
  exit 11
fi

changed=0
sync_unit() {
  local src="$1" dst="$SD/$(basename "$1")"
  [ -f "$src" ] || { echo "[timers] ERROR: missing $src" >&2; exit 12; }
  if [ ! -f "$dst" ] || ! cmp -s "$src" "$dst"; then
    install -m 0644 "$src" "$dst.new.$$" && mv -f "$dst.new.$$" "$dst"
    echo "[timers] installed $dst"
    changed=1
  fi
}
for u in estate-sweep patch-floors; do
  sync_unit "$APP_DIR/scripts/deploy/systemd/gatetest-$u.service"
  sync_unit "$APP_DIR/scripts/deploy/systemd/gatetest-$u.timer"
done
sync_unit "$APP_DIR/scripts/audit/systemd/gatetest-audit.service"
sync_unit "$APP_DIR/scripts/audit/systemd/gatetest-audit.timer"
if [ "$changed" = 1 ]; then "$SYSTEMCTL" daemon-reload; fi
"$SYSTEMCTL" enable --now gatetest-estate-sweep.timer gatetest-patch-floors.timer gatetest-audit.timer
echo "[timers] enabled: gatetest-estate-sweep.timer gatetest-patch-floors.timer gatetest-audit.timer"
