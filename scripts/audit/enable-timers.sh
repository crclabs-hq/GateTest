#!/usr/bin/env bash
# Install and enable the three timers an existing box can be missing, idempotently (root).
#
# Measured 2026-12-12: gatetest-estate-sweep.timer and gatetest-patch-floors.timer were
# inactive on gatetest-1. bootstrap.sh copies their units but never enabled them, and the
# unprivileged deploy user cannot (infra/polkit/50-gatetest-restart-web.rules allows only
# gatetest-web.service; sync-units.sh syncs only the web unit). So the one command is:
#
#   sudo bash /opt/gatetest/scripts/audit/enable-timers.sh
#
# What it does, in order, and stops non-zero at the first failure:
#   1. stages every unit, timer and drop-in (infra/systemd/<unit>.service.d-<NN>-<name>.conf ->
#      <unit>.service.d/<NN>-<name>.conf, bootstrap's mapping) into a root-only directory and
#      installs from that copy, so the bytes installed are the bytes copied, never re-read
#      from the checkout; nothing is replaced unless every copy succeeded;
#   2. daemon-reload only when something changed;
#   3. asks systemd for each service's EFFECTIVE User= (base unit plus drop-ins). Empty, root,
#      0 or unreadable: that unit is not enabled and the script exits 13 with nothing enabled
#      (the estate sweep's base unit has no User=; its 20-harden drop-in supplies it);
#   4. enables the three timers.
# Remaining risk, stated plainly: root copies unit text from a checkout the unprivileged
# gatetest user can write (the same exposure as scripts/deploy/sync-units.sh). The effective-user
# check stops a unit that would run as root; it cannot prove the ExecStart paths are unmodified.
# Test seams: GATETEST_APP_DIR, ENABLE_TIMERS_DIR, ENABLE_TIMERS_SYSTEMCTL, ENABLE_TIMERS_INSTALL,
# ENABLE_TIMERS_MV, ENABLE_TIMERS_ALLOW_NONROOT=1.
set -euo pipefail

unset CDPATH # a caller's CDPATH must not redirect the cd below
APP_DIR="${GATETEST_APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
SD="${ENABLE_TIMERS_DIR:-/etc/systemd/system}"
SYSTEMCTL="${ENABLE_TIMERS_SYSTEMCTL:-systemctl}"
INSTALL="${ENABLE_TIMERS_INSTALL:-install}"
MV="${ENABLE_TIMERS_MV:-mv}"
UNITS="estate-sweep patch-floors audit"

if [ "$(id -u)" != "0" ] && [ "${ENABLE_TIMERS_ALLOW_NONROOT:-0}" != "1" ]; then
  echo "[timers] NOT CHECKED: only root may install or enable units; run: sudo bash $APP_DIR/scripts/audit/enable-timers.sh" >&2
  exit 11
fi
fail() { echo "[timers] ERROR: $2; nothing further was changed or enabled" >&2; exit "$1"; }

[ -d "$SD" ] || fail 12 "unit directory $SD does not exist"
STAGE="$(mktemp -d "$SD/.gatetest-stage.XXXXXX")" || fail 14 "cannot create a staging directory in $SD"
trap 'rm -rf "$STAGE"' EXIT
chmod 0700 "$STAGE" || fail 14 "cannot restrict $STAGE"

PAIRS=() # "staged|destination"
n=0
stage() {
  local src="$1" dst="$2"
  [ -f "$src" ] || fail 12 "missing $src"
  n=$((n + 1))
  local tmp="$STAGE/$n"
  "$INSTALL" -m 0644 "$src" "$tmp" || fail 14 "could not copy $src; no unit was replaced"
  [ -f "$tmp" ] || fail 14 "copy of $src left no file; no unit was replaced"
  if [ ! -f "$dst" ] || ! cmp -s "$tmp" "$dst"; then PAIRS+=("$tmp|$dst"); fi
}
shopt -s nullglob
for u in $UNITS; do
  base="gatetest-$u"
  if [ "$u" = audit ]; then dir="$APP_DIR/scripts/audit/systemd"; else dir="$APP_DIR/scripts/deploy/systemd"; fi
  stage "$dir/$base.service" "$SD/$base.service"
  stage "$dir/$base.timer" "$SD/$base.timer"
  for f in "$APP_DIR"/infra/systemd/"$base".service.d-*.conf; do
    b="$(basename "$f")"
    stage "$f" "$SD/$base.service.d/${b#*.service.d-}"
  done
done

changed=0
for pair in ${PAIRS[@]+"${PAIRS[@]}"}; do
  tmp="${pair%%|*}"; dst="${pair#*|}"
  mkdir -p "$(dirname "$dst")" || fail 14 "cannot create $(dirname "$dst")"
  part="$dst.new.$$"
  cp -p "$tmp" "$part" || { rm -f "$part"; fail 14 "could not write $part"; }
  "$MV" -f "$part" "$dst" || { rm -f "$part"; fail 14 "could not replace $dst"; }
  echo "[timers] installed $dst"
  changed=1
done
if [ "$changed" = 1 ]; then "$SYSTEMCTL" daemon-reload || fail 15 "systemctl daemon-reload failed"; fi

bad=0
for u in $UNITS; do
  who="$("$SYSTEMCTL" show -p User --value "gatetest-$u.service" 2>/dev/null)" || who="?unreadable"
  case "$who" in
    ''|root|0|'?unreadable')
      echo "[timers] REFUSED: gatetest-$u.service would run as '${who:-<empty>}' (effective User= unreadable, empty or root); gatetest-$u.timer is NOT enabled" >&2
      bad=1 ;;
  esac
done
[ "$bad" = 0 ] || exit 13
"$SYSTEMCTL" enable --now gatetest-estate-sweep.timer gatetest-patch-floors.timer gatetest-audit.timer || fail 16 "systemctl enable failed"
echo "[timers] enabled: gatetest-estate-sweep.timer gatetest-patch-floors.timer gatetest-audit.timer"
