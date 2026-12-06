#!/usr/bin/env bash
# tick.sh — drive one of GateTest's periodic endpoints from the production box.
#
# Usage: tick.sh /api/scan/worker/tick
#
# ── Why this exists ─────────────────────────────────────────────────────────
# CLAUDE.md quality bar #12 requires a scheduler hitting /api/scan/worker/tick
# (~2 min) and /api/watches/tick (~5 min). Nothing did. The intended driver was
# the cron-ticks GitHub Actions workflow, but that needs a CRON_SECRET *repo
# secret* which is unset, so it has been disarmed — while the box itself has
# had CRON_SECRET in website/.env.local all along.
#
# Depending on GitHub Actions to drive a box that can drive itself also breaks
# Forbidden #3 in spirit: a critical user flow (a queued scan ever running)
# should not hang off an external system. This keeps the queue draining from
# the machine that owns it. These timers are the only driver: the off-box
# cron-ticks workflow was deleted on 2026-10-26 (decision D-F, GT-0.6).
set -euo pipefail

ENDPOINT="${1:?usage: tick.sh <endpoint-path>}"
APP_DIR="${GATETEST_APP_DIR:-/opt/gatetest}"
ENV_FILE="$APP_DIR/website/.env.local"
# The service binds 127.0.0.1:3000 (infra/systemd/gatetest-web.service). Hit it directly
# rather than looping out through the public hostname and back in.
BASE="${GATETEST_TICK_BASE:-http://127.0.0.1:3000}"

if [ ! -r "$ENV_FILE" ]; then
  echo "tick: cannot read $ENV_FILE" >&2
  exit 1
fi

# Read the secret without sourcing the file — .env.local holds every production
# credential, and sourcing it would export all of them into this process.
SECRET="$(sed -n 's/^CRON_SECRET=//p' "$ENV_FILE" | head -n1 | tr -d '"'"'"'' | tr -d '\r')"
if [ -z "$SECRET" ]; then
  echo "tick: CRON_SECRET not set in $ENV_FILE" >&2
  exit 1
fi

# --fail-with-body would be nicer but is curl 7.76+; keep it portable.
# The header goes to curl on stdin as a config line (-K -), never as an
# argument: a process's arguments are readable by every local user through
# `ps` and /proc/<pid>/cmdline, and a read-only `ps` on gatetest-1 on
# 2026-11-15 showed the CRON_SECRET this way. Same pattern as pull-deploy.sh.
# A web restart (deploy, secrets apply) refuses connections for a few seconds, and a tick that
# lands in that window failed three times in a row (audit A9, 2026-11-30). Retry only what a
# restart looks like: a refused connection (curl exit 7) or a 502/503/504 from the front door.
# A timeout (curl exit 28) also prints 000 but is final: the request may still be running a scan,
# and asking again would start another beside it.
# Bounded: GATETEST_TICK_ATTEMPTS tries (default 5), sleeping GATETEST_TICK_BACKOFF seconds
# (default 2) doubling each time, so about 30 s in all; then one clear failure. Any other answer,
# 401 included, is final: retrying a bad secret only hides it.
ATTEMPTS="${GATETEST_TICK_ATTEMPTS:-5}"
DELAY="${GATETEST_TICK_BACKOFF:-2}"
# Per-invocation response file (mktemp, 0600) so concurrent ticks never clobber
# each other's body and predictable /tmp paths cannot be symlink-clobbered (CWE-377).
TMP_BASE="${TMPDIR:-/tmp}"
BODY_FILE="$(mktemp "${TMP_BASE%/}/gatetest-tick-body.XXXXXX")"
trap 'rm -f -- "$BODY_FILE"' EXIT
TRY=1
while :; do
  # curl's exit code is judged below, not swallowed: 7 is the restart signal.
  RC=0
  if CODE="$(printf 'header = "Authorization: Bearer %s"\n' "$SECRET" | \
    curl -s -K - -o "$BODY_FILE" -w '%{http_code}' -m 120 \
    -X POST "$BASE$ENDPOINT")"; then RC=0; else RC=$?; fi
  case "$RC:$CODE" in 7:*|0:502|0:503|0:504) RESTARTING=1 ;; *) RESTARTING=0 ;; esac
  if [ "$RC" != 0 ] && [ "$RESTARTING" = 0 ]; then
    echo "tick $ENDPOINT -> curl exit $RC (HTTP ${CODE:-none}); not retried" >&2
    exit 1
  fi
  if [ "$RESTARTING" = 0 ]; then break; fi
  if [ "$TRY" -ge "$ATTEMPTS" ]; then
    echo "tick $ENDPOINT -> web not reachable after $TRY attempts (last HTTP ${CODE:-none}); failing" >&2
    exit 1
  fi
  echo "tick $ENDPOINT -> HTTP ${CODE:-none} (web restarting?), retry $TRY/$((ATTEMPTS - 1)) in ${DELAY}s" >&2
  sleep "$DELAY"
  TRY=$((TRY + 1))
  DELAY=$((DELAY * 2))
done
BODY=""
if [ -r "$BODY_FILE" ]; then
  BODY="$(head -c 500 "$BODY_FILE")"
fi

echo "tick $ENDPOINT -> HTTP $CODE $BODY"

# These endpoints answer 200 with {"ok":false,"error":...} on internal failure —
# that is how `column q.host does not exist` went unnoticed for so long. Treat a
# false `ok` as a failure so `systemctl list-timers` / journal show it.
if [ "$CODE" != "200" ]; then
  exit 1
fi
case "$BODY" in
  *'"ok":false'*) echo "tick: endpoint reported ok:false" >&2; exit 1 ;;
esac
