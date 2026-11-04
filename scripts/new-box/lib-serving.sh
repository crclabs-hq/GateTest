#!/usr/bin/env bash
# Serving-state guard for scripts/new-box/bootstrap.sh (ADR-009 §7).
#
# Why it exists: bootstrap used to run `systemctl stop caddy` and
# `systemctl disable --now gatetest-pull-deploy.timer` unconditionally. Both
# are right on a FIRST install (do not let Caddy attempt ACME before DNS points
# here; do not let auto-deploy run before stage 3 has verified the data) and
# both took production down on a RE-RUN against a box that was already serving
# (measured on gatetest-1, 2026-11-03: site off, auto-deploy off until noticed).
#
# So: snapshot what is running BEFORE the installers touch anything, then put
# each thing back the way it was found. A box that was serving stays serving
# (Caddy is restarted onto the validated config, never left stopped); a fresh box is held back exactly as before.
# The deploy timer is restored rather than flock-held because the timer's state
# is what survives the run; a lock only covers the minutes bootstrap runs.

serving_state_save() {
  SERVING_CADDY_ACTIVE=0
  SERVING_DEPLOY_TIMER_ENABLED=0
  if systemctl is-active --quiet caddy 2>/dev/null; then SERVING_CADDY_ACTIVE=1; fi
  if systemctl is-enabled --quiet gatetest-pull-deploy.timer 2>/dev/null; then SERVING_DEPLOY_TIMER_ENABLED=1; fi
}

serving_state_settle() {
  if [ "${SERVING_CADDY_ACTIVE:-0}" = 1 ]; then
    # Already serving, so DNS points here and the certificates exist. The
    # Caddyfile sets `admin off`, so `reload` has no API to talk to: a restart
    # (config already validated by the caller) is how it applies, a second or
    # two of retry at the front door, not the outage `stop` was.
    systemctl restart caddy
  else
    # First install: do NOT start Caddy before DNS points here (failed ACME
    # attempts are rate-limited by Let's Encrypt).
    systemctl stop caddy
  fi
}

serving_state_settle_timers() {
  # install-pull-deploy.sh runs `enable --now`; undo that only if it was off.
  # No `|| true`: a timer that cannot be set fails the run loudly (set -e), never
  # leaves auto-deploy silently off.
  if [ "${SERVING_DEPLOY_TIMER_ENABLED:-0}" = 1 ]; then
    systemctl enable --now gatetest-pull-deploy.timer
  else
    systemctl disable --now gatetest-pull-deploy.timer
  fi
}
