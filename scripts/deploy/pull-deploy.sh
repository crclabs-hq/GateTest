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
#                                the ONE deploy lock: deploy-on-box.sh takes the
#                                same file when a human runs it directly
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
#   PULL_DEPLOY_BUILT_COMMIT_FILE  the marker a successful build leaves inside
#                                the build it made, naming the commit it was
#                                built from (default: $APP_DIR/website/.next/
#                                GATETEST_BUILT_COMMIT; deploy-on-box.sh writes
#                                it). Tests point it at a throwaway build.
#   PULL_DEPLOY_BACKOFF_BASE_S   first wait after a failed deploy of a commit
#                                (default: 300, one timer interval); doubles
#                                per further failure of the SAME commit
#   PULL_DEPLOY_BACKOFF_MAX_S    the longest wait (default: 3600)
#   PULL_DEPLOY_RETRY_NOW        1 = ignore a running backoff for this one run
#                                (an operator who has just fixed the box)
#   PULL_DEPLOY_CLOCK_EPOCH      the backoff's "now", in epoch seconds — tests
#                                only; unset, it is the real clock
#
# WHAT "up-to-date" MEANS (2026-10-25). Not "the checkout is at origin/main":
# deploy-on-box.sh resets the checkout to the target BEFORE it builds, so a
# failed build leaves the checkout current and the old build serving. That
# day PR 6987's build failed on the box ("deploy-on-box.sh exited 1",
# consecutiveFailures 1) and the very next tick reported "up-to-date",
# consecutiveFailures 0, because the checkout matched and the OLD build's
# BUILD_ID was still on disk — while /api/platform-status kept reporting the
# old commit. "up-to-date" now needs all three: the checkout at origin/main,
# the build on disk marked with that commit, and that commit verified
# serving by a deploy that exited 0 (deploy-on-box.sh's health step checks the
# public /api/platform-status commit). Anything less rebuilds, and a rebuild
# that fails extends the failure streak instead of resetting it.
#
# BACKOFF (review of PR 6994). Rebuilding whenever the target is not built and
# serving must not turn a failure that repeats into npm install + next build +
# a restart on the production box every five minutes. A deploy attempt is
# recorded in $STATUS_FILE.attempt BEFORE deploy-on-box.sh runs (so a run
# killed mid-build counts too): target commit, attempt number, next retry.
# After the n-th failed attempt at the same commit the next attempt waits
# BASE * 2^(n-1) seconds, capped at MAX — with the 5-minute timer, a retry
# after 1, 2, 4, 8 ticks, then hourly. A tick inside that window does not run
# deploy-on-box.sh; it writes result "backoff" (never a success: the failure
# streak, the failing step and its tail are carried, and nextRetryAt says
# when) and exits 75. origin/main moving to another commit ends the backoff
# at once — the attempt record names the commit it is about. A success
# deletes the record.
#
# A HELD TICK STILL LOOKS (review of PR 6994, N1). Holding used to run
# nothing, so after a manual deploy or a fix on the box the status read
# "backoff" for up to an hour while production served the target. A held
# tick now does the cheap check: when the checkout is main at the target AND
# the build marker names the target, it asks the public /api/platform-status
# (one request, the same field and host deploy-on-box.sh's health step
# reads). If that reports the target too, the tick records "deployed"
# (reason "verified while held: ..."), sets serving, and deletes the attempt
# record — no rebuild, no deploy-on-box.sh. If either check fails it stays
# held exactly as before. The marker is read first, so a held tick whose
# build is not the target makes no request at all.
#
# Status line fields beyond at/before/after/result/reason/run:
#   built    the commit of the build on disk (the marker), "" when unmarked
#   serving  the last commit a deploy verified serving — carried from line to
#            line, so a failed tick still names what production is on
#   step     the deploy-on-box.sh step that failed (scripts/deploy/
#            deploy-log-tail.js STEPS), "" unless deploy-on-box.sh failed
#   logTail  that step's last lines, redacted and capped by the same script.
#            Admin-only: website/app/lib/pull-deploy-status.js never hands it
#            to the public /api/platform-status.
#   attempts     failed (or still-running) deploy attempts at "after"; 0 once
#                one succeeds
#   nextRetryAt  when a backoff ends ("" when none is running)
#   buildNode / buildNpm    the Node and npm that made the build on disk
#                (GATETEST_BUILT_TOOLCHAIN beside the commit marker); "" when
#                the build is unmarked
#   deployNode / deployNpm  the Node and npm the LAST deploy attempt ran with
#                (deploy-on-box.sh's `[deploy] toolchain:` line), carried from
#                line to line, so a build that fails — even at the toolchain
#                step's own Node floor — still names the box's Node. Version
#                strings only (X.Y.Z), so they are safe on the public
#                /api/platform-status. 2026-10-25: a Node-22.15+ prebuild
#                failed every deploy for an hour and the box's Node was
#                never measured.
#   nodeFloor    the website/package.json engines.node floor the LAST deploy
#                attempt checked its Node against ("X.Y.Z", from
#                deploy-on-box.sh's "meets the build's floor" line), or
#                "unchecked" when that commit declared no engines.node (every
#                commit before PR 7013 — deploy-on-box.sh warns and builds);
#                "" when no attempt has said. Carried like deployNode.
#   migrateOverride  "<mode>: <reason>" when this attempt consumed the operator
#                override file (recorded by deploy-on-box.sh in $STATUS_FILE.override, not read from the log; its `[deploy] migrate: OVERRIDE`
#                line, the audit trail of docs/deploy/PULL-DEPLOY.md "The
#                operator override"); "" otherwise. NOT carried: it records one
#                attempt. The reason is charset-limited by deploy-on-box.sh.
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
# The last commit a deploy verified serving. A line written before "serving"
# existed carries it only as a "deployed" result's "after" (that deploy exited
# 0); any other old line is unknown, and unknown is never "up-to-date".
PREV_SERVING="$(prev_status_field serving)"
PREV_DEPLOY_NODE="$(prev_status_field deployNode)"
PREV_DEPLOY_NPM="$(prev_status_field deployNpm)"
PREV_NODE_FLOOR="$(prev_status_field nodeFloor)"
if [ -z "$PREV_SERVING" ] && [ "$PREV_RESULT" = "deployed" ]; then
  PREV_SERVING="$(prev_status_field after)"
fi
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
SERVING="$PREV_SERVING"
FAILED_STEP=""
LOG_TAIL_JSON='""'
BUILT_COMMIT_FILE="${PULL_DEPLOY_BUILT_COMMIT_FILE:-$APP_DIR/website/.next/GATETEST_BUILT_COMMIT}"

# A version string (X.Y.Z, a leading v allowed) or "" — the only shape the
# toolchain fields ever carry into the status file and the public endpoint.
version_or_empty() {
  if [[ "$1" =~ ^v?[0-9]+\.[0-9]+\.[0-9]+$ ]]; then printf '%s' "$1"; fi
}
DEPLOY_NODE="$(version_or_empty "$PREV_DEPLOY_NODE")"
DEPLOY_NPM="$(version_or_empty "$PREV_DEPLOY_NPM")"
# "X.Y.Z" (no leading v: it is an engines floor) or "unchecked", else "".
node_floor_or_empty() {
  if [ "$1" = "unchecked" ] || [[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then printf '%s' "$1"; fi
}
NODE_FLOOR="$(node_floor_or_empty "$PREV_NODE_FLOOR")"
MIGRATE_OVERRIDE=""

# The commit the public site reports serving ("" when it cannot be read) —
# the same URL, the same field (the FIRST "commit" key, the top-level build
# stamp) and the same parameter expansion as deploy-on-box.sh's
# served_commit, so a missing key is "", never a pipefail exit. Used only by
# a held tick (header, "A HELD TICK STILL LOOKS").
PUBLIC_HOST="${PULL_DEPLOY_PUBLIC_HOST:-gatetest.io}"
HEALTH_URL="${GATETEST_HEALTH_URL:-https://${PUBLIC_HOST}/api/platform-status}"
served_commit() {
  local body="" rest=""
  if ! body="$(curl -s --max-time 15 "$HEALTH_URL")"; then body=""; fi
  rest="${body#*\"commit\":\"}"
  [ "$rest" != "$body" ] || return 0
  printf '%s' "${rest%%\"*}"
}

# The commit of the build on disk: the marker's first line when it is a full
# sha AND the build beside it has its BUILD_ID (the file `next build` writes
# last); "" otherwise. Same marker deploy-on-box.sh's built_commit_of reads.
built_commit() {
  local v=""
  [ -r "$BUILT_COMMIT_FILE" ] || return 0
  [ -f "$(dirname "$BUILT_COMMIT_FILE")/BUILD_ID" ] || return 0
  if ! v="$(head -n1 "$BUILT_COMMIT_FILE")"; then return 0; fi
  case "$v" in
    *[!0-9a-f]*) return 0 ;;
  esac
  [ "${#v}" -eq 40 ] || return 0
  printf '%s' "$v"
}

# "<mode>: <reason>" for the migrate override, else "". Only the two modes and a
# reason in the charset deploy-on-box.sh already limits it to survive, so nothing
# else can reach the status file or the public endpoint.
override_or_empty() {
  case "$1" in
    skip-snapshot:\ *|skip-migrate:\ *) ;;
    *) return 0 ;;
  esac
  case "$1" in
    *[!A-Za-z0-9\ .,:\;_/@\(\)#=+-]*) return 0 ;;
  esac
  printf '%s' "${1:0:230}"
}

# What made the build on disk: `node` or `npm` from GATETEST_BUILT_TOOLCHAIN
# beside the commit marker (deploy-on-box.sh writes both), and only while
# that build is a marked one — "" otherwise.
built_toolchain() {
  local f v=""
  f="$(dirname "$BUILT_COMMIT_FILE")/GATETEST_BUILT_TOOLCHAIN"
  [ -n "$(built_commit)" ] || return 0
  [ -r "$f" ] || return 0
  if ! v="$(sed -n "s/^$1=//p" "$f" | head -n1)"; then return 0; fi
  version_or_empty "$v"
}

# --- the attempt record (BACKOFF, header) — one key=value per line.
ATTEMPT_FILE="$STATUS_FILE.attempt"
attempt_field() {
  local v=""
  [ -r "$ATTEMPT_FILE" ] || return 0
  if v="$(sed -n "s/^$1=\([0-9A-Za-z:-]*\)$/\1/p" "$ATTEMPT_FILE" | head -n1)"; then printf '%s' "$v"; fi
}
# A non-negative integer, or the default.
int_or() {
  case "$1" in
    ''|*[!0-9]*) printf '%s' "$2" ;;
    *) printf '%s' "$1" ;;
  esac
}
# Epoch seconds as UTC ISO-8601 (GNU date, as on the box — flock above is
# Linux-only already); "" if date cannot say.
iso_at() {
  local v=""
  if v="$(date -u -d "@$1" +%FT%TZ)"; then printf '%s' "$v"; fi
}
ATTEMPT_TARGET="$(attempt_field target)"
ATTEMPTS="$(int_or "$(attempt_field attempts)" 0)"
NEXT_RETRY_EPOCH="$(int_or "$(attempt_field next)" 0)"
NEXT_RETRY_AT="$(attempt_field nextAt)"
BACKOFF_BASE_S="$(int_or "${PULL_DEPLOY_BACKOFF_BASE_S:-}" 300)"
BACKOFF_MAX_S="$(int_or "${PULL_DEPLOY_BACKOFF_MAX_S:-}" 3600)"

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
  # the streak the PREVIOUS status line recorded. Only a SUCCESS resets it —
  # "deployed", or "up-to-date", which since 2026-10-25 means the target
  # commit is built and verified serving. "waiting-for-ci" is neither: a new
  # commit waiting for its CI says nothing about the failed deploy before it,
  # so it carries the streak unchanged rather than hiding it.
  local consecutive_failures="" first_failed_at=""
  case "$RESULT" in
    failed)
      if [ "$PREV_CONSECUTIVE_FAILURES" -gt 0 ] && [ -n "$PREV_FIRST_FAILED_AT" ]; then
        consecutive_failures=$((PREV_CONSECUTIVE_FAILURES + 1))
        first_failed_at="$PREV_FIRST_FAILED_AT"
      else
        consecutive_failures=1
        first_failed_at="$(date -u +%FT%TZ)"
      fi
      ;;
    deployed|up-to-date)
      consecutive_failures=0
      first_failed_at=""
      ;;
    *)
      consecutive_failures="$PREV_CONSECUTIVE_FAILURES"
      first_failed_at="$PREV_FIRST_FAILED_AT"
      ;;
  esac

  # The tail arrives as one JSON string literal from deploy-log-tail.js;
  # anything else is replaced, never spliced in.
  local tail_json="$LOG_TAIL_JSON"
  case "$tail_json" in
    \"*\") ;;
    *) tail_json='""' ;;
  esac
  case "$tail_json" in
    *$'\n'*) tail_json='""' ;;
  esac
  local step="$FAILED_STEP"
  case "$step" in
    *[!a-z-]*) step="" ;;
  esac

  if ! printf '{"at":"%s","before":"%s","after":"%s","result":"%s","reason":"%s","consecutiveFailures":%s,"firstFailedAt":"%s","run":"%s","built":"%s","serving":"%s","step":"%s","logTail":%s,"attempts":%s,"nextRetryAt":"%s","buildNode":"%s","buildNpm":"%s","deployNode":"%s","deployNpm":"%s","nodeFloor":"%s","migrateOverride":"%s"}\n' \
    "$(date -u +%FT%TZ)" "$BEFORE" "$AFTER" "$RESULT" "$escaped_reason" "$consecutive_failures" "$first_failed_at" "$RUN_ID" \
    "$(built_commit)" "$SERVING" "$step" "$tail_json" "$(int_or "$ATTEMPTS" 0)" "$NEXT_RETRY_AT" \
    "$(built_toolchain node)" "$(built_toolchain npm)" "$(version_or_empty "$DEPLOY_NODE")" "$(version_or_empty "$DEPLOY_NPM")" \
    "$(node_floor_or_empty "$NODE_FLOOR")" "$(override_or_empty "$MIGRATE_OVERRIDE")" > "$tmp" 2>/dev/null; then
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
# Who holds it, for a second deploy's "another deploy is running (pid N)".
# deploy-on-box.sh (piped in below) inherits this fd and takes nothing more.
echo "$$" > "$LOCK_FILE.pid" 2>/dev/null || true
export PULL_DEPLOY_LOCK_HELD="$LOCK_FILE"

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

# The attempt record speaks only for the commit it names: main moving to
# another commit ends any backoff here.
if [ "$ATTEMPT_TARGET" != "$AFTER" ]; then
  ATTEMPTS=0
  NEXT_RETRY_EPOCH=0
  NEXT_RETRY_AT=""
fi

# "Up to date" means the checkout, the build on disk AND the verified
# serving commit are all $AFTER (the header, "WHAT up-to-date MEANS"). On
# 2026-09-23 a wiped .next left the box serving a bare 500 for 36 hours while
# this branch reported nothing to do (#723: no build on disk); on 2026-10-25 a
# failed build left the checkout current and the old build serving, and this
# branch reported "up-to-date" with the failure count reset to 0.
REBUILT=0
REBUILD_WHY=""
FORCE_BUILD_ARGS=()
if [ "$BEFORE" = "$AFTER" ] && [ "$CURRENT_BRANCH" = "main" ]; then
  ON_DISK="$(built_commit)"
  if [ "$ON_DISK" = "$AFTER" ] && [ "$SERVING" = "$AFTER" ]; then
    RESULT="up-to-date"
    REASON=""
    ATTEMPTS=0
    NEXT_RETRY_AT=""
    echo "[pull-deploy] up to date at $AFTER (built and serving)"
    write_status
    exit 0
  fi
  REBUILT=1
  if [ "$ON_DISK" != "$AFTER" ]; then
    ON_DISK_TEXT="missing or unmarked"
    [ -z "$ON_DISK" ] || ON_DISK_TEXT="from ${ON_DISK:0:12}"
    REBUILD_WHY="the checkout is at ${AFTER:0:12} but the build on disk is $ON_DISK_TEXT ($BUILT_COMMIT_FILE)"
    echo "[pull-deploy] $REBUILD_WHY — rebuilding"
    FORCE_BUILD_ARGS=(--force-build)
  else
    # The build is already the target; only "serving" is unverified (a
    # failed health check, a killed run, a status line from before "serving"
    # existed). No --force-build: deploy-on-box.sh's own up-to-date branch
    # checks the marker and asks the public site — one request — and rebuilds
    # only if the site does not report the commit.
    SERVING_TEXT="none recorded"
    [ -z "$SERVING" ] || SERVING_TEXT="${SERVING:0:12}"
    REBUILD_WHY="the build on disk is ${AFTER:0:12} but no deploy has verified it serving (last verified serving: $SERVING_TEXT)"
    echo "[pull-deploy] $REBUILD_WHY — verifying"
  fi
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

# --- BACKOFF (header): a commit whose deploy keeps failing is retried on a
# --- doubling schedule, not every tick. Checked before the CI gate, so a
# --- held tick costs nothing but this file read.
NOW_EPOCH="$(int_or "${PULL_DEPLOY_CLOCK_EPOCH:-}" "$(date +%s)")"
if [ "$ATTEMPTS" -gt 0 ] && [ "$NOW_EPOCH" -lt "$NEXT_RETRY_EPOCH" ] && [ "${PULL_DEPLOY_RETRY_NOW:-0}" != "1" ]; then
  # The cheap check (header, "A HELD TICK STILL LOOKS"): the marker first,
  # then — only if it is the target — one request to the public site.
  HELD_CHECK_TEXT=""
  if [ "$BEFORE" = "$AFTER" ] && [ "$CURRENT_BRANCH" = "main" ] && [ "$(built_commit)" = "$AFTER" ]; then
    LIVE_COMMIT="$(served_commit)"
    if [ "$LIVE_COMMIT" = "$AFTER" ]; then
      RESULT="deployed"
      REASON="verified while held: the build on disk and $HEALTH_URL both report ${AFTER:0:12} (deployed outside this timer, or fixed on the box); $ATTEMPTS failed attempt(s) cleared, nothing rebuilt"
      SERVING="$AFTER"
      ATTEMPTS=0
      NEXT_RETRY_AT=""
      if ! rm -f "$ATTEMPT_FILE"; then
        echo "[pull-deploy] WARNING: could not remove $ATTEMPT_FILE" >&2
      fi
      echo "[pull-deploy] $REASON"
      write_status
      exit 0
    fi
    LIVE_TEXT="${LIVE_COMMIT:0:12}"
    [ -n "$LIVE_COMMIT" ] || LIVE_TEXT="no readable commit"
    HELD_CHECK_TEXT="; checked: the build on disk is ${AFTER:0:12} but the public site reports $LIVE_TEXT"
  fi
  RESULT="backoff"
  # Carry the last failure's step and tail, so the reason stays visible on
  # every held tick (one parser: deploy-log-tail.js --carry).
  CARRY_OUT=""
  if CARRY_OUT="$(node "$APP_DIR/scripts/deploy/deploy-log-tail.js" --carry "$STATUS_FILE")"; then
    FAILED_STEP="${CARRY_OUT%%$'\n'*}"
    LOG_TAIL_JSON="${CARRY_OUT#*$'\n'}"
  fi
  STEP_TEXT=""
  [ -z "$FAILED_STEP" ] || STEP_TEXT=", last at step $FAILED_STEP"
  REASON="holding: $ATTEMPTS failed deploy attempt(s) at ${AFTER:0:12}$STEP_TEXT; next retry at ${NEXT_RETRY_AT:-epoch $NEXT_RETRY_EPOCH}, or as soon as origin/main moves (PULL_DEPLOY_RETRY_NOW=1 retries now)$HELD_CHECK_TEXT"
  echo "[pull-deploy] $REASON"
  write_status
  exit 75
fi

# --- Gluecron origin: the commit must have passed Gluecron's merge gate. ---
# GitHub's main can only hold commits whose four required checks passed
# (branch protection), so the GitHub path needs no call. Gluecron's main has
# no such guarantee the box can rely on, so the box asks Gluecron's runs API
# whether "CI — merge gate" succeeded on exactly $AFTER, and then deploys
# exactly $AFTER (PULL_DEPLOY_TARGET_COMMIT), never whatever main has moved to
# since. A rebuild of the commit already checked out ($REBUILT) is not
# re-checked — the checkout only ever reaches a Gluecron commit through a
# deploy this gate already passed — but it is still pinned: without the pin,
# deploy-on-box.sh's own fetch would build whatever main had moved to in
# between, a commit nobody checked.
DEPLOY_PIN_ENV=()
if [ "$CI_SOURCE" = "gluecron" ]; then
  if [ "$REBUILT" = "0" ]; then gluecron_ci_gate; fi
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

# Record this attempt BEFORE it runs: a run killed mid-build (TimeoutStartSec,
# OOM) never reaches the code below, and must still count toward the backoff.
ATTEMPTS=$((ATTEMPTS + 1))
BACKOFF_WAIT_S="$BACKOFF_BASE_S"
i=1
while [ "$i" -lt "$ATTEMPTS" ] && [ "$BACKOFF_WAIT_S" -lt "$BACKOFF_MAX_S" ]; do
  BACKOFF_WAIT_S=$((BACKOFF_WAIT_S * 2))
  i=$((i + 1))
done
[ "$BACKOFF_WAIT_S" -le "$BACKOFF_MAX_S" ] || BACKOFF_WAIT_S="$BACKOFF_MAX_S"
# A tenth of the wait is slack, so a timer that fires a few seconds early
# still lands on the tick the schedule means.
NEXT_RETRY_EPOCH=$((NOW_EPOCH + BACKOFF_WAIT_S - BACKOFF_WAIT_S / 10))
NEXT_RETRY_AT="$(iso_at "$NEXT_RETRY_EPOCH")"
ATTEMPT_TMP="$ATTEMPT_FILE.tmp.$$"
if ! printf 'target=%s\nattempts=%s\nnext=%s\nnextAt=%s\n' "$AFTER" "$ATTEMPTS" "$NEXT_RETRY_EPOCH" "$NEXT_RETRY_AT" > "$ATTEMPT_TMP" || ! mv "$ATTEMPT_TMP" "$ATTEMPT_FILE"; then
  echo "[pull-deploy] WARNING: could not record this attempt in $ATTEMPT_FILE — a repeated failure will not back off" >&2
fi

# deploy-on-box.sh's output goes to the journal as before AND to DEPLOY_LOG,
# so a failure can be named by its step (see deploy-log-tail.js). The log is
# the raw output — the same text the journal holds — so it is created
# owner-only; only its redacted tail ever reaches the status file.
DEPLOY_LOG="$STATUS_FILE.deploy.log"
if ! mkdir -p "$(dirname "$DEPLOY_LOG")" || ! (umask 077 && : > "$DEPLOY_LOG" && chmod 600 "$DEPLOY_LOG"); then
  echo "[pull-deploy] WARNING: could not create $DEPLOY_LOG — a failure will be reported without its step" >&2
fi
# The record deploy-on-box.sh writes when it consumes the operator override
# (a file, not a log line: see "The operator override this attempt consumed").
OVERRIDE_RECORD="$STATUS_FILE.override"
if ! rm -f "$OVERRIDE_RECORD"; then
  echo "[pull-deploy] WARNING: could not clear $OVERRIDE_RECORD - migrateOverride may be stale" >&2
fi
export GATETEST_OVERRIDE_RECORD="$OVERRIDE_RECORD"
set +e
if [ "$RESTART_MODE" = "in-place" ]; then
  git show origin/main:scripts/deploy/deploy-on-box.sh | env ${DEPLOY_PIN_ENV[@]+"${DEPLOY_PIN_ENV[@]}"} GATETEST_APP_DIR="$APP_DIR" PULL_DEPLOY_INPLACE=1 bash -s -- ${FORCE_BUILD_ARGS[@]+"${FORCE_BUILD_ARGS[@]}"} 2>&1 | tee "$DEPLOY_LOG"
else
  git show origin/main:scripts/deploy/deploy-on-box.sh | \
    env ${DEPLOY_PIN_ENV[@]+"${DEPLOY_PIN_ENV[@]}"} \
    GATETEST_APP_DIR="$APP_DIR" \
    GATETEST_RESTART_CMD="$APP_DIR/scripts/deploy/blue-green-restart.sh" \
    PULL_DEPLOY_EXPECTED_COMMIT="$AFTER" \
    bash -s -- ${FORCE_BUILD_ARGS[@]+"${FORCE_BUILD_ARGS[@]}"} 2>&1 | tee "$DEPLOY_LOG"
fi
PIPE_RC=("${PIPESTATUS[@]}")
set -e
# The deploy's verdict is bash's (the middle of the pipeline). git show
# failing means bash ran an empty or cut-off script; tee failing is only the
# copy, never the deploy.
SHOW_RC="${PIPE_RC[0]}"
DEPLOY_RC="${PIPE_RC[1]}"
if [ "$DEPLOY_RC" -eq 0 ] && [ "$SHOW_RC" -ne 0 ]; then DEPLOY_RC="$SHOW_RC"; fi

# The toolchain this attempt ran with, from deploy-on-box.sh's own line
# (header, deployNode). An attempt that never reached the toolchain step —
# the up-to-date re-verify, a sync failure — keeps the last one recorded.
TOOLCHAIN_LINE=""
if [ -r "$DEPLOY_LOG" ]; then
  if ! TOOLCHAIN_LINE="$(grep -a '^\[deploy\] toolchain: node ' "$DEPLOY_LOG" | tail -n1)"; then TOOLCHAIN_LINE=""; fi
fi
if [ -n "$TOOLCHAIN_LINE" ]; then
  TC_NODE="${TOOLCHAIN_LINE#\[deploy\] toolchain: node }"
  TC_NODE="${TC_NODE%%,*}"
  TC_NPM="${TOOLCHAIN_LINE##*, npm }"
  DEPLOY_NODE="$(version_or_empty "$TC_NODE")"
  DEPLOY_NPM="$(version_or_empty "$TC_NPM")"
  # The floor this attempt checked (header, nodeFloor): "unchecked" for a
  # commit with no engines.node, else the floor its Node was found to meet,
  # else "" (refused, or killed before it said).
  NODE_FLOOR=""
  if grep -aqxF '[deploy] toolchain: no engines.node in this commit — floor not checked' "$DEPLOY_LOG"; then
    NODE_FLOOR="unchecked"
  else
    FLOOR_LINE=""
    if ! FLOOR_LINE="$(grep -a "^\[deploy\] toolchain: Node .* meets the build's floor >=" "$DEPLOY_LOG" | tail -n1)"; then FLOOR_LINE=""; fi
    if [ -n "$FLOOR_LINE" ]; then NODE_FLOOR="$(node_floor_or_empty "${FLOOR_LINE##*>=}")"; fi
  fi
fi

# The operator override this attempt consumed (header, migrateOverride). Read
# from the record file deploy-on-box.sh writes, NEVER grepped out of
# $DEPLOY_LOG: that log carries npm/next build output, and a line shaped like
# the marker there would spoof the field. override_or_empty re-validates it.
if [ -r "$OVERRIDE_RECORD" ]; then
  if ! MIGRATE_OVERRIDE="$(head -n1 "$OVERRIDE_RECORD" | tr -d '\r')"; then MIGRATE_OVERRIDE=""; fi
fi

if [ "$DEPLOY_RC" -eq 0 ]; then
  RESULT="deployed"
  REASON=""
  # Exit 0 includes deploy-on-box.sh's health check (its up-to-date branch or
  # its health step): the public site reports $AFTER.
  SERVING="$AFTER"
  ATTEMPTS=0
  NEXT_RETRY_AT=""
  if ! rm -f "$ATTEMPT_FILE"; then
    echo "[pull-deploy] WARNING: could not remove $ATTEMPT_FILE" >&2
  fi
  if [ "$REBUILT" = "1" ] && [ "${#FORCE_BUILD_ARGS[@]}" -gt 0 ]; then
    REASON="rebuilt: $REBUILD_WHY"
  elif [ "$REBUILT" = "1" ]; then
    REASON="verified: $REBUILD_WHY; deploy-on-box.sh confirmed the public site reports it"
  fi
else
  RESULT="failed"
  if [ "$SHOW_RC" -ne 0 ]; then
    REASON="could not read scripts/deploy/deploy-on-box.sh from origin/main (git show exited $SHOW_RC)"
  else
    # Step and tail from the one parser. If it cannot run, the failure is
    # still recorded — with the step unknown and no tail, never an
    # unredacted one.
    TAIL_OUT=""
    if [ -r "$DEPLOY_LOG" ] && TAIL_OUT="$(node "$APP_DIR/scripts/deploy/deploy-log-tail.js" < "$DEPLOY_LOG")"; then
      FAILED_STEP="${TAIL_OUT%%$'\n'*}"
      LOG_TAIL_JSON="${TAIL_OUT#*$'\n'}"
    else
      FAILED_STEP=""
      LOG_TAIL_JSON='"(no log tail: scripts/deploy/deploy-log-tail.js could not read the deploy log)"'
    fi
    if [ -n "$FAILED_STEP" ]; then
      REASON="deploy-on-box.sh exited $DEPLOY_RC at step $FAILED_STEP"
    else
      REASON="deploy-on-box.sh exited $DEPLOY_RC (no step recorded)"
    fi
    # A refusal names what blocked it (deploy-on-box.sh refusal_names: paths or
    # a branch name, never contents). The log is raw output, so the line is
    # re-validated here against the same strict shape before it joins the
    # reason that /api/platform-status serves; anything else is dropped.
    REFUSAL_RE='^\[deploy\] refused: (unexpected tracked changes|wrong branch): [A-Za-z0-9._/@+(), -]+$'
    REFUSAL_LINE=""
    if [ -r "$DEPLOY_LOG" ]; then
      if ! REFUSAL_LINE="$(grep -a '^\[deploy\] refused: ' "$DEPLOY_LOG" | tail -n1)"; then REFUSAL_LINE=""; fi
    fi
    # Length is checked apart: a {1,700} repeat exceeds the 255 limit of BSD regex.
    if [ -n "$REFUSAL_LINE" ] && [ "${#REFUSAL_LINE}" -le 700 ] && [[ "$REFUSAL_LINE" =~ $REFUSAL_RE ]]; then
      REASON="$REASON; ${REFUSAL_LINE#\[deploy\] }"
    fi
  fi
fi
write_status
exit "$DEPLOY_RC"
