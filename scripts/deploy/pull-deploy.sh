#!/usr/bin/env bash
# pull-deploy.sh — run ON the production box from a systemd timer. The box
# deploys itself; nothing reaches in.
#
# Box 161 closed public SSH (port 22) on 2026-09-16 as part of estate
# hardening, so .github/workflows/deploy-box.yml can no longer SSH in to run
# scripts/deploy/deploy-on-box.sh. This is the replacement: instead of GitHub
# pushing a deploy to the box, the box pulls on a 5-minute timer
# (gatetest-pull-deploy.timer) and deploys itself when origin/main has moved.
#
# The common case (nothing new) costs exactly one `git fetch` — no build, no
# work. See docs/deploy/PULL-DEPLOY.md for install + operations.
#
# Environment (optional):
#   GATETEST_APP_DIR             repo checkout path        (default: /opt/gatetest)
#   PULL_DEPLOY_LOCK             flock path                (default: /var/lock/gatetest-pull-deploy.lock)
#   PULL_DEPLOY_STATUS_FILE      one-line JSON status path (default: /var/lib/gatetest/pull-deploy-status.json)
#   PULL_DEPLOY_EXPECTED_ORIGIN  newline-separated list of origin URLs this box
#                                is allowed to deploy from — overrides the
#                                built-in allowlist (the GitHub repo and the
#                                Gluecron repo). Tests use this to point at a
#                                throwaway repo; there is no other reason to
#                                set it.
#
# Deploying from Gluecron (docs/deploy/PULL-DEPLOY.md "Deploying from
# Gluecron"). When origin is https://gluecron.com/ccantynz/gatetest, a commit
# deploys only after Gluecron's own CI ("CI — merge gate", .gluecron/workflows/
# ci.yml) has a successful run on it. That check is read from Gluecron's runs
# API with a read token; GitHub's origin needs none because branch protection
# already guarantees it (see "Security model").
#   PULL_DEPLOY_GLUECRON_TOKEN_FILE  file holding the repository's read-only
#                                Gluecron deploy token (gcdt_...). It is the
#                                box's ONE Gluecron credential: this script
#                                sends it to the runs API, and git fetch reads
#                                the same file through the credential helper
#                                the runbook installs. A PAT that can read the
#                                repository also works here.
#                                (default: /etc/gatetest/gluecron-ci-read.token)
#   PULL_DEPLOY_GLUECRON_API     API origin (default: https://gluecron.com)
#   PULL_DEPLOY_GLUECRON_REPO    owner/repo (default: ccantynz/gatetest)
#   PULL_DEPLOY_GLUECRON_WORKFLOW  workflow file name (default: ci.yml)
#   PULL_DEPLOY_CI_MAX_WAIT_MIN  minutes a commit may sit without a green run
#                                before the wait is reported as a failure
#                                (default: 180)
#   PULL_DEPLOY_CI_SOURCE        github | gluecron — normally derived from the
#                                origin URL; tests set it to exercise the
#                                Gluecron path against a throwaway repo.
#   PULL_DEPLOY_INPLACE          1 = restart the single existing unit in place
#                                instead of blue/green (a box with only one
#                                port free). Default is blue/green via
#                                scripts/deploy/blue-green-restart.sh — see
#                                docs/deploy/PULL-DEPLOY.md "Blue/green" for
#                                the rest of that script's env vars.
set -euo pipefail

APP_DIR="${GATETEST_APP_DIR:-/opt/gatetest}"
LOCK_FILE="${PULL_DEPLOY_LOCK:-/var/lock/gatetest-pull-deploy.lock}"
STATUS_FILE="${PULL_DEPLOY_STATUS_FILE:-/var/lib/gatetest/pull-deploy-status.json}"

# --- issue #706 part 3: read the PREVIOUS status before this run overwrites
# --- it, so a run of consecutive failures can be counted without a database
# --- — just the one file this script already owns. Field extraction is a
# --- grep+sed pair rather than a jq dependency: nothing else in this script
# --- (or deploy-on-box.sh) assumes jq is installed on the box, and the JSON
# --- this file holds is always the flat, single-line shape write_status()
# --- below produces, never nested.
prev_status_field() {
  # A quoted-string field, e.g. "result":"failed" -> failed. Empty (not an
  # error) when the file is absent, unreadable, or the key isn't present —
  # a first-ever run on a fresh box has no prior status to read. Reads only
  # the LAST line: pull-deploy-onfailure.sh (issue #706 part 3) APPENDS
  # rather than replaces, so a file left by a killed run can have more than
  # one JSON object in it — the newest one is always the one that matters,
  # same as website/app/lib/pull-deploy-status.js reads on the API side.
  # The pipeline runs inside an `if` condition: under `set -eo pipefail` a key that is
  # absent makes grep exit 1, a bare command substitution inherits that status,
  # and the assignment would end the whole script before it had written any
  # status at all (a status file from before #706 has no firstFailedAt; the
  # OnFailure append writes consecutiveFailures as null). An absent key is
  # an empty string, never a fatal error.
  [ -r "$STATUS_FILE" ] || { printf ''; return 0; }
  local v=""
  if v="$(tail -n1 "$STATUS_FILE" 2>/dev/null | grep -o "\"$1\":\"[^\"]*\"" | head -n1 | sed -E "s/.*:\"([^\"]*)\"/\1/")"; then printf "%s" "$v"; fi
}
prev_status_int_field() {
  # An unquoted integer field, e.g. "consecutiveFailures":3 -> 3. Same
  # last-line-only reasoning as prev_status_field above.
  [ -r "$STATUS_FILE" ] || { printf ''; return 0; }
  local v=""
  if v="$(tail -n1 "$STATUS_FILE" 2>/dev/null | grep -o "\"$1\":[0-9]\+" | head -n1 | sed -E "s/.*:([0-9]+)/\1/")"; then printf "%s" "$v"; fi
}
PREV_RESULT="$(prev_status_field result)"
PREV_CONSECUTIVE_FAILURES="$(prev_status_int_field consecutiveFailures)"
PREV_FIRST_FAILED_AT="$(prev_status_field firstFailedAt)"
if [ -z "$PREV_CONSECUTIVE_FAILURES" ]; then
  # No integer count on the last line. A "failed" line without one is the
  # OnFailure append (consecutiveFailures:null): that killed run WAS a
  # failure, so it counts as one; anything else starts from zero.
  if [ "$PREV_RESULT" = "failed" ]; then PREV_CONSECUTIVE_FAILURES=1; else PREV_CONSECUTIVE_FAILURES=0; fi
fi

# Box 161 hosts other products; anyone who can land a commit on THIS repo's
# main effectively gets root on the box the moment this timer runs it. Branch
# protection (four required checks, no force-push) is what stands between a
# contributor and the box today — see docs/deploy/PULL-DEPLOY.md "Security
# model". These two checks are the box-side backstop for that trust chain:
# never execute anything piped from git without first confirming (a) it came
# from the real repo and (b) it is a fast-forward of what is already deployed.
#
# Exactly two repositories are allowed: GitHub's crclabs-hq/GateTest (either
# remote form) and Gluecron's ccantynz/gatetest (2026-10-08, GitHub Actions
# stopped running; docs/ops/off-github.md).
DEFAULT_EXPECTED_ORIGINS='https://github.com/crclabs-hq/GateTest
git@github.com:crclabs-hq/GateTest.git
https://gluecron.com/ccantynz/gatetest'
EXPECTED_ORIGINS="${PULL_DEPLOY_EXPECTED_ORIGIN:-$DEFAULT_EXPECTED_ORIGINS}"

BEFORE=""
AFTER=""
RESULT="failed"
REASON=""

# The systemd invocation this run belongs to ($INVOCATION_ID is set by systemd
# for every service start; empty for a manual run). It is written into the
# status line as "run" so pull-deploy-onfailure.sh can tell, from evidence,
# whether the run that just failed already recorded its own reason — see that
# script. Sanitised to [A-Za-z0-9-] because it is spliced into JSON.
RUN_ID="${INVOCATION_ID:-}"
RUN_ID="${RUN_ID//[^A-Za-z0-9-]/}"

# https://github.com/org/repo(.git) and git@github.com:org/repo(.git) both
# normalise to the same string, so a box configured with either remote form
# still matches.
#
# Credentials in an https URL (https://deploy:<token>@gluecron.com/..., the
# form a Gluecron deploy token is documented with) are not part of WHICH
# repository it is, so they are dropped before comparing.
normalize_origin() {
  local raw="${1%.git}"
  case "$raw" in
    git@github.com:*) raw="https://github.com/${raw#git@github.com:}" ;;
    https://*)
      local rest="${raw#https://}"
      local authority="${rest%%/*}"
      local path="${rest#"$authority"}"
      raw="https://${authority##*@}${path}"
      ;;
  esac
  printf '%s\n' "$raw"
}

# Never write a credential into the status file or the journal: the status
# file is served by /api/platform-status. Masks the userinfo of any URL.
redact_urls() {
  printf '%s' "$1" | sed -E 's#(://)[^/@[:space:]]+@#\1***@#g'
}

# Which CI answers "may this commit deploy": GitHub (branch protection, no
# call needed) or Gluecron (the runs API, below).
ci_source_for() {
  case "$1" in
    https://gluecron.com/*) printf 'gluecron\n' ;;
    *) printf 'github\n' ;;
  esac
}

# Best-effort: a status file that cannot be written is a warning, never a
# deploy failure — the deploy's own exit code is still the truth.
write_status() {
  local dir tmp
  dir="$(dirname "$STATUS_FILE")"
  if ! mkdir -p "$dir" 2>/dev/null; then
    echo "[pull-deploy] WARNING: could not create $dir — status not recorded" >&2
    return 0
  fi
  tmp="$STATUS_FILE.tmp.$$"
  local escaped_reason
  escaped_reason="$(redact_urls "$REASON" | sed 's/\\/\\\\/g; s/"/\\"/g')"

  # issue #706 part 3: consecutiveFailures / firstFailedAt. A failure extends
  # the streak the PREVIOUS status file recorded (only when that run was ALSO
  # a failure — any success resets it); a non-failure result always resets
  # both to zero/empty, so a single good tick clears a run of prior trouble.
  local consecutive_failures="" first_failed_at=""
  if [ "$RESULT" = "failed" ]; then
    if [ "$PREV_RESULT" = "failed" ] && [ -n "$PREV_FIRST_FAILED_AT" ]; then
      consecutive_failures=$((PREV_CONSECUTIVE_FAILURES + 1))
      first_failed_at="$PREV_FIRST_FAILED_AT"
    else
      consecutive_failures=1
      first_failed_at="$(date -u +%FT%TZ)"
    fi
  else
    consecutive_failures=0
    first_failed_at=""
  fi

  if ! printf '{"at":"%s","before":"%s","after":"%s","result":"%s","reason":"%s","consecutiveFailures":%s,"firstFailedAt":"%s","run":"%s"}\n' \
    "$(date -u +%FT%TZ)" "$BEFORE" "$AFTER" "$RESULT" "$escaped_reason" "$consecutive_failures" "$first_failed_at" "$RUN_ID" > "$tmp" 2>/dev/null; then
    echo "[pull-deploy] WARNING: could not write $tmp — status not recorded" >&2
    rm -f "$tmp" 2>/dev/null
    return 0
  fi
  if ! mv "$tmp" "$STATUS_FILE" 2>/dev/null; then
    echo "[pull-deploy] WARNING: could not move status into place at $STATUS_FILE" >&2
    rm -f "$tmp" 2>/dev/null
  fi
  return 0
}

fail() {
  REASON="$1"
  RESULT="failed"
  echo "[pull-deploy] ERROR: $(redact_urls "$REASON")" >&2
  write_status
  exit "${2:-1}"
}

# Gluecron's verdict on $AFTER. Returns only when a successful run of the
# merge gate exists on that exact commit; otherwise records why and exits:
#   - no token / API unreachable / unreadable answer  -> failed (exit 1)
#   - the merge gate failed on $AFTER                  -> failed (exit 1)
#   - no verdict yet (queued, running, not started)    -> waiting-for-ci (exit 0)
#     ...unless $AFTER has waited longer than PULL_DEPLOY_CI_MAX_WAIT_MIN,
#     which is reported as failed so a stalled CI cannot look like "fine".
# The token goes to curl on stdin (-K -), never on the command line, so it is
# not visible in the process list.
gluecron_ci_gate() {
  local api="${PULL_DEPLOY_GLUECRON_API:-https://gluecron.com}"
  local repo="${PULL_DEPLOY_GLUECRON_REPO:-ccantynz/gatetest}"
  local workflow="${PULL_DEPLOY_GLUECRON_WORKFLOW:-ci.yml}"
  local token_file="${PULL_DEPLOY_GLUECRON_TOKEN_FILE:-/etc/gatetest/gluecron-ci-read.token}"
  local max_wait_min="${PULL_DEPLOY_CI_MAX_WAIT_MIN:-180}"
  local short="${AFTER:0:12}"
  local url="$api/api/v2/repos/$repo/actions/workflows/$workflow/runs?head_sha=$AFTER&per_page=100"

  if [ ! -r "$token_file" ] || [ ! -s "$token_file" ]; then
    fail "Gluecron CI check needs a read token in $token_file (docs/deploy/PULL-DEPLOY.md, 'Deploying from Gluecron'); refusing to deploy $short without knowing its CI result"
  fi
  local token=""
  if ! token="$(tr -d '[:space:]' < "$token_file")"; then
    fail "could not read the Gluecron read token at $token_file"
  fi

  # The status dir may not exist on a box's first Gluecron tick; without it
  # curl's -o fails and misreads as "runs API unreachable".
  mkdir -p "$(dirname "$STATUS_FILE")"
  local body_file="$STATUS_FILE.ci-body.$$"
  local http_code="000"
  if ! http_code="$(printf 'header = "Authorization: Bearer %s"\n' "$token" | \
      curl -sS -K - -o "$body_file" -w '%{http_code}' --max-time 30 "$url")"; then
    rm -f "$body_file" 2>/dev/null
    fail "Gluecron runs API unreachable at $api (curl exit, HTTP ${http_code:-000}); not deploying $short"
  fi
  if [ "$http_code" != "200" ]; then
    rm -f "$body_file" 2>/dev/null
    fail "Gluecron runs API answered HTTP $http_code for $repo/$workflow (404 = the token cannot read the repository, 403 = the deploy token belongs to a different repository, 401 = token revoked, mistyped, or this Gluecron does not yet accept deploy tokens on the runs API); not deploying $short"
  fi

  local verdict_line=""
  if ! verdict_line="$(node "$APP_DIR/scripts/deploy/gluecron-ci-verdict.js" "$AFTER" < "$body_file")"; then
    rm -f "$body_file" 2>/dev/null
    fail "could not read the Gluecron runs API answer for $short (scripts/deploy/gluecron-ci-verdict.js failed)"
  fi
  rm -f "$body_file" 2>/dev/null

  local verdict="${verdict_line%% *}"
  local detail="${verdict_line#* }"
  case "$verdict" in
    green)
      echo "[pull-deploy] Gluecron CI passed on $short: $detail"
      return 0
      ;;
    red)
      fail "Gluecron CI ($workflow) failed on $short: $detail; production stays on ${BEFORE:0:12} until main is green"
      ;;
    pending|none)
      # HONESTY CAVEAT: the stall alarm is anchored to the commit's COMMITTER
      # date, not to when this box first saw it. A fast-forward of an old
      # commit can trip "after N minutes" on the very first tick while its
      # gate run is genuinely still queued (false ops alarm, self-heals on
      # green); a future-dated commit never trips it. Anchoring to first-seen
      # time in the status file would make it exact — accepted debt for now.
      local committed_at=0 now age_min
      if ! committed_at="$(git show -s --format=%ct "$AFTER")"; then committed_at=0; fi
      now="$(date +%s)"
      age_min=$(( (now - committed_at) / 60 ))
      if [ "$committed_at" -gt 0 ] && [ "$age_min" -gt "$max_wait_min" ]; then
        fail "no successful Gluecron CI run on $short after ${age_min} minutes ($detail); is the Gluecron runner working? Not deploying"
      fi
      RESULT="waiting-for-ci"
      REASON="Gluecron CI ($workflow) has no verdict on $short yet: $detail"
      echo "[pull-deploy] $REASON — will check again next tick"
      write_status
      exit 0
      ;;
    *)
      fail "unexpected Gluecron CI verdict '$verdict_line' for $short"
      ;;
  esac
}

cd "$APP_DIR"

# --- Provenance check (a): this must be the real repo, not something an ---
# --- attacker pointed `origin` at.                                      ---
if ! ACTUAL_ORIGIN="$(git remote get-url origin)"; then
  fail "could not read 'git remote get-url origin' in $APP_DIR"
fi
ACTUAL_NORM="$(normalize_origin "$ACTUAL_ORIGIN")"
ORIGIN_OK=0
while IFS= read -r candidate; do
  [ -n "$candidate" ] || continue
  if [ "$(normalize_origin "$candidate")" = "$ACTUAL_NORM" ]; then
    ORIGIN_OK=1
    break
  fi
done <<EOF_ORIGINS
$EXPECTED_ORIGINS
EOF_ORIGINS
if [ "$ORIGIN_OK" -ne 1 ]; then
  fail "origin remote is not the expected GateTest repository (got '$ACTUAL_ORIGIN')"
fi

CI_SOURCE="${PULL_DEPLOY_CI_SOURCE:-$(ci_source_for "$ACTUAL_NORM")}"
case "$CI_SOURCE" in
  github|gluecron) ;;
  *) fail "PULL_DEPLOY_CI_SOURCE must be github or gluecron (got '$CI_SOURCE')" ;;
esac

# --- Serialize: two ticks must never overlap. A held lock is not a failure —
# --- the other tick owns this run and will report its own status.
LOCK_DIR="$(dirname "$LOCK_FILE")"
mkdir -p "$LOCK_DIR"
exec 200>"$LOCK_FILE"
if ! flock -n 200; then
  echo "[pull-deploy] another run already holds the lock — exiting"
  exit 0
fi

# GIT_TERMINAL_PROMPT=0: a revoked token or an interactive credential helper
# must never hang this unattended tick waiting on stdin — it must fail fast
# with something on stderr instead. That stderr is exactly what names the
# failure below (issue #706 part 3): before this, a failed fetch propagated
# through `set -e` with no call to fail()/write_status, so the status file
# kept reporting whatever the PREVIOUS tick had written while fetches were
# silently failing tick after tick.
FETCH_LOG="$STATUS_FILE.fetch-log.$$"
FETCH_RC=0
GIT_TERMINAL_PROMPT=0 git fetch origin main 2>"$FETCH_LOG" || FETCH_RC=$?
# Show git's own stderr on ours. Inside an `if` so a failure to print it is
# reported, never swallowed (bashSafety pipe-true / devnull-swallow).
if [ -s "$FETCH_LOG" ]; then
  if ! cat "$FETCH_LOG" >&2; then echo "[pull-deploy] WARNING: could not print $FETCH_LOG" >&2; fi
fi
if [ "$FETCH_RC" -ne 0 ]; then
  FETCH_FIRST_LINE=""
  if ! FETCH_FIRST_LINE="$(head -n1 "$FETCH_LOG" 2>/dev/null)"; then FETCH_FIRST_LINE=""; fi
  rm -f "$FETCH_LOG" 2>/dev/null
  fail "git fetch failed: ${FETCH_FIRST_LINE:-git fetch exited $FETCH_RC with no output on stderr}"
fi
rm -f "$FETCH_LOG" 2>/dev/null

BEFORE="$(git rev-parse HEAD)"
AFTER="$(git rev-parse origin/main)"
CURRENT_BRANCH="$(git rev-parse --abbrev-ref HEAD)"

# "Up to date" means up to date AND built. On 2026-09-23 a wiped .next left
# the box serving a bare 500 on every static route for 36 hours while this
# branch reported nothing to do on every tick (#723). The build marker is the
# one file `next build` writes last; its absence means no usable build.
BUILD_MARKER="${PULL_DEPLOY_BUILD_MARKER:-$APP_DIR/website/.next/BUILD_ID}"
REBUILT=0
FORCE_BUILD_ARGS=()
if [ "$BEFORE" = "$AFTER" ] && [ "$CURRENT_BRANCH" = "main" ]; then
  if [ -f "$BUILD_MARKER" ]; then
    RESULT="up-to-date"
    REASON=""
    echo "[pull-deploy] up to date at $AFTER"
    write_status
    exit 0
  fi
  echo "[pull-deploy] up to date at $AFTER but no production build on disk ($BUILD_MARKER missing) — rebuilding"
  REBUILT=1
  FORCE_BUILD_ARGS=(--force-build)
fi

# --- Provenance check (b): origin/main must be a fast-forward of what is ---
# --- already deployed. A rewritten or force-pushed main (branch protection ---
# --- forbids force-push, but this is the box-side backstop, not a substitute ---
# --- for it) must never be deployed silently.
if ! git merge-base --is-ancestor "$BEFORE" "$AFTER"; then
  # Name the deployed sha and say what to do. A box checkout can carry a
  # commit that is not on GitHub (2026-09-27: 126c290b, three days of ticks
  # each refusing in about a second); "not a fast-forward" alone sent the
  # handoffs looking for a timeout or an OOM kill instead. This refusal is
  # deliberate provenance protection, so it never resets the box itself.
  fail "origin/main is not a fast-forward of the deployed commit ${BEFORE:0:12}: that commit is not on origin/main (${AFTER:0:12}), so this box's checkout has a local commit or origin/main was rewritten; refusing to deploy. Recovery is a deliberate human act: DEPLOY_RECOVER=1 (docs/deploy/PULL-DEPLOY.md, 'How recovery differs')"
fi

echo "[pull-deploy] $BEFORE -> $AFTER"

# --- Gluecron origin: the commit must have passed Gluecron's merge gate. ---
# GitHub's main can only hold commits whose four required checks passed
# (branch protection), so the GitHub path needs no call. Gluecron's main has
# no such guarantee the box can rely on, so the box asks Gluecron's runs API
# whether "CI — merge gate" succeeded on exactly $AFTER, and then deploys
# exactly $AFTER (PULL_DEPLOY_TARGET_COMMIT), never whatever main has moved to
# since. A rebuild of the commit already deployed ($REBUILT) is not a new
# commit and is not re-checked.
DEPLOY_PIN_ENV=()
if [ "$CI_SOURCE" = "gluecron" ] && [ "$REBUILT" = "0" ]; then
  gluecron_ci_gate
  DEPLOY_PIN_ENV=(PULL_DEPLOY_TARGET_COMMIT="$AFTER")
fi

echo "[pull-deploy] deploying from origin/main (never this box's stale copy — same reason deploy-box.yml streams the script instead of exec'ing the box's own)"

# Run the deploy script AS PUBLISHED ON origin/main, not the box's own copy —
# a fix to the deploy script can never reach the box through the box's own
# stale script (see the long comment on this exact point in
# .github/workflows/deploy-box.yml, "Deploy over SSH").
#
# Restart strategy (issue #663): deploy-on-box.sh already supports a restart
# override, GATETEST_RESTART_CMD ("if -n GATETEST_RESTART_CMD; bash -c
# $GATETEST_RESTART_CMD" instead of its own systemd/pm2 auto-detect). Unless
# PULL_DEPLOY_INPLACE=1 (a box with only one port free), point that override
# at scripts/deploy/blue-green-restart.sh — see docs/deploy/PULL-DEPLOY.md
# "Blue/green" for what it does and how it flips the real front door
# (Coolify's Traefik, verified on box 161 2026-09-22 — not the
# tallrig-bun-gateway CLAUDE.md's Deployment Doctrine describes as the
# intended end state; Caddy and nginx remain untouched either way). $APP_DIR
# is already reset to $AFTER by deploy-on-box.sh's sync phase by the time the
# restart runs, so this reads from the just-deployed tree, not the box's
# previous copy.
# --- Never leave production frozen: blue/green needs the templated unit and
# --- the active-port file on this box (docs/deploy/PULL-DEPLOY.md "Blue/green",
# --- owner-run install). If either is missing, say so and deploy in place —
# --- the old behaviour with its brief 502 — rather than abort every tick
# --- until someone notices the live commit has stopped moving.
RESTART_MODE="blue-green"
if [ "${PULL_DEPLOY_INPLACE:-0}" = "1" ]; then
  RESTART_MODE="in-place"
  echo "[pull-deploy] PULL_DEPLOY_INPLACE=1 — restarting in place"
elif ! systemctl cat "${PULL_DEPLOY_UNIT_TEMPLATE:-gatetest-web@}.service" >/dev/null 2>&1; then
  RESTART_MODE="in-place"
  echo "[pull-deploy] WARNING: blue/green not installed on this box (no ${PULL_DEPLOY_UNIT_TEMPLATE:-gatetest-web@}.service template) — deploying in place; run scripts/deploy/install-pull-deploy.sh to enable zero-downtime deploys"
elif [ ! -r "${PULL_DEPLOY_ACTIVE_PORT_FILE:-/var/lib/gatetest/pull-deploy-active-port}" ]; then
  RESTART_MODE="in-place"
  echo "[pull-deploy] WARNING: blue/green installed but no active-port file at ${PULL_DEPLOY_ACTIVE_PORT_FILE:-/var/lib/gatetest/pull-deploy-active-port} — deploying in place; finish the bootstrap step in docs/deploy/PULL-DEPLOY.md"
fi

set +e
if [ "$RESTART_MODE" = "in-place" ]; then
  git show origin/main:scripts/deploy/deploy-on-box.sh | env ${DEPLOY_PIN_ENV[@]+"${DEPLOY_PIN_ENV[@]}"} GATETEST_APP_DIR="$APP_DIR" PULL_DEPLOY_INPLACE=1 bash -s -- ${FORCE_BUILD_ARGS[@]+"${FORCE_BUILD_ARGS[@]}"}
else
  git show origin/main:scripts/deploy/deploy-on-box.sh | \
    env ${DEPLOY_PIN_ENV[@]+"${DEPLOY_PIN_ENV[@]}"} \
    GATETEST_APP_DIR="$APP_DIR" \
    GATETEST_RESTART_CMD="$APP_DIR/scripts/deploy/blue-green-restart.sh" \
    PULL_DEPLOY_EXPECTED_COMMIT="$AFTER" \
    bash -s -- ${FORCE_BUILD_ARGS[@]+"${FORCE_BUILD_ARGS[@]}"}
fi
DEPLOY_RC=$?
set -e

if [ "$DEPLOY_RC" -eq 0 ]; then
  RESULT="deployed"
  REASON=""
  [ "$REBUILT" = "1" ] && REASON="rebuilt: build output was missing at $BUILD_MARKER"
else
  RESULT="failed"
  REASON="deploy-on-box.sh exited $DEPLOY_RC"
fi
write_status
exit "$DEPLOY_RC"
