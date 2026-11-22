#!/usr/bin/env bash
# Keep the installed web unit (and its drop-ins) equal to the checkout's, so the memory limits the code assumes
# (NODE_OPTIONS, MemoryHigh, MemoryMax, OOMPolicy in infra/systemd/gatetest-web.service) are the ones the box runs.
#
# Why this exists: the unit is installed by scripts/new-box/bootstrap.sh only; a deploy pulls, builds and restarts.
# Code that depends on new limits would otherwise run under the old ones (measured 2026-11-22: MemoryMax 2G and no
# heap bound while the engine child budget assumes 3072M).
#
#   sync-units.sh check   exit 0 = installed units equal the checkout's, 10 = they differ (the names are printed)
#   sync-units.sh apply   install the differing files, then ONE `systemctl daemon-reload`; exit 0 done (or nothing
#                         to do: idempotent), 11 = not root (the deploy user may not change unit files, ADR-009:
#                         infra/polkit/50-gatetest-restart-web.rules), 12 = an install or the reload failed
#
# Same install the bootstrap does (`put`, scripts/new-box/lib-harden.sh): mode 0644, owner root:root, written next
# to the target and renamed, so a failed install leaves the old unit in place.
# Test seams (all default to the real thing): GATETEST_APP_DIR, SYNC_UNITS_DIR, SYNC_UNITS_SYSTEMCTL, SYNC_UNITS_ANALYZE,
# SYNC_UNITS_OWNER ("" = do not chown), SYNC_UNITS_ALLOW_NONROOT=1.
set -euo pipefail

APP_DIR="${GATETEST_APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
SD="${SYNC_UNITS_DIR:-/etc/systemd/system}"
SYSTEMCTL="${SYNC_UNITS_SYSTEMCTL:-systemctl}"
OWNER="${SYNC_UNITS_OWNER-root:root}"
MODE_ARG="${1:-check}"

# Pairs "source|target": the web unit, and every drop-in bootstrap would place for it
# (infra/systemd/gatetest-web.service.d-<NN>-<name>.conf -> <unit>.service.d/<NN>-<name>.conf).
pairs() {
  [ -f "$APP_DIR/infra/systemd/gatetest-web.service" ] && echo "$APP_DIR/infra/systemd/gatetest-web.service|$SD/gatetest-web.service"
  local f b conf
  for f in "$APP_DIR"/infra/systemd/gatetest-web.service.d-*.conf; do
    [ -e "$f" ] || continue
    b="$(basename "$f")"; conf="${b#*.service.d-}"
    echo "$f|$SD/gatetest-web.service.d/$conf"
  done
  return 0
}

differing() {
  local pair src dst
  while IFS= read -r pair; do
    [ -n "$pair" ] || continue
    src="${pair%%|*}"; dst="${pair#*|}"
    if [ ! -f "$dst" ] || ! cmp -s "$src" "$dst"; then echo "$pair"; fi
  done < <(pairs)
}

DIFFS="$(differing)"
case "$MODE_ARG" in
  check)
    if [ -z "$DIFFS" ]; then echo "[units] in sync"; exit 0; fi
    while IFS= read -r p; do echo "[units] differs: ${p#*|}"; done <<< "$DIFFS"
    exit 10
    ;;
  apply)
    if [ -z "$DIFFS" ]; then echo "[units] in sync, nothing to do"; exit 0; fi
    if [ "$(id -u)" != "0" ] && [ "${SYNC_UNITS_ALLOW_NONROOT:-0}" != "1" ]; then
      echo "[units] NOT CHECKED: the installed unit differs from the checkout's and only root may change unit files; run: sudo bash $APP_DIR/scripts/deploy/sync-units.sh apply" >&2
      exit 11
    fi
    # systemd-analyze (when the box has it) must accept every file before ANY is installed: a bad unit never replaces a good one.
    if command -v "${SYNC_UNITS_ANALYZE:-systemd-analyze}" >/dev/null 2>&1; then
      while IFS= read -r pair; do
        src="${pair%%|*}"
        if ! "${SYNC_UNITS_ANALYZE:-systemd-analyze}" verify "$src" >&2; then
          echo "[units] ERROR: systemd-analyze verify refused $src; nothing was installed, the old unit stays" >&2
          exit 12
        fi
      done <<< "$DIFFS"
    else
      echo "[units] systemd-analyze not available: unit files not verified before install" >&2
    fi
    while IFS= read -r pair; do
      src="${pair%%|*}"; dst="${pair#*|}"
      mkdir -p "$(dirname "$dst")" || { echo "[units] ERROR: cannot create $(dirname "$dst")" >&2; exit 12; }
      tmp="$dst.new.$$"
      if ! install -m 0644 ${OWNER:+-o "${OWNER%%:*}" -g "${OWNER#*:}"} "$src" "$tmp" || ! mv -f "$tmp" "$dst"; then
        rm -f "$tmp"
        echo "[units] ERROR: could not install $dst; the old unit stays" >&2
        exit 12
      fi
      echo "[units] installed $dst"
    done <<< "$DIFFS"
    if ! "$SYSTEMCTL" daemon-reload; then echo "[units] ERROR: systemctl daemon-reload failed" >&2; exit 12; fi
    echo "[units] daemon-reload done"
    ;;
  *)
    echo "usage: sync-units.sh check|apply" >&2
    exit 2
    ;;
esac
