#!/usr/bin/env bash
# blue-green-restart.sh — restart the one gatetest-web unit in place. The file
# keeps its historical name (secrets-apply.sh, install-secrets.sh and the
# medic's wait model refer to it); the blue/green cutover it used to drive
# (a templated per-port web unit, a Traefik dynamic-file switch and a
# public smoke) belonged to box 161, which was destroyed, and is removed.
#
# On `gatetest-1` there is one web unit, `gatetest-web`, bound to
# 127.0.0.1:3000 behind Caddy (infra/systemd/gatetest-web.service). A restart
# is `systemctl restart`: SIGTERM, up to TimeoutStopSec (30 s) for the app to
# hand running scans back to the queue, then the start. Caddy retries the
# upstream for a few seconds (lb_try_duration in infra/caddy/Caddyfile), which
# covers the gap. The one wait here is that systemctl call; the medic's bound
# (website/app/lib/medic/cases.js) reads TimeoutStopSec from the unit file.
#
# Environment (optional):
#   PULL_DEPLOY_INPLACE_UNIT   the unit to restart  (default: gatetest-web)
set -euo pipefail

log() { echo "[restart] $*"; }

UNIT="${PULL_DEPLOY_INPLACE_UNIT:-gatetest-web}"
log "restarting '$UNIT' in place (Caddy retries the upstream across the gap)"
systemctl restart "$UNIT"
