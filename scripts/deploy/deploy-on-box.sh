#!/usr/bin/env bash
# deploy-on-box.sh — run ON the production box (the host in BOX_SSH_HOST) to bring the
# live site up to date with origin/main. Idempotent; safe to re-run.
#
# Called two ways:
#   1. Manually over SSH:      bash scripts/deploy/deploy-on-box.sh
#   2. By the deploy-box.yml GitHub Action on every push to main.
#
# Environment (set on the box, optional):
#   GATETEST_APP_DIR      — repo checkout path   (default: the repo this script lives in)
#   GATETEST_RESTART_CMD  — restart command      (default: auto-detect pm2 'gatetest',
#                           then systemd 'gatetest', else warn and skip)
#   PULL_DEPLOY_TARGET_COMMIT — deploy exactly this commit instead of whatever
#                           origin/main is at fetch time. Set only by
#                           pull-deploy.sh when the box deploys from Gluecron,
#                           where it has just checked that commit's CI run
#                           (docs/deploy/PULL-DEPLOY.md "Deploying from
#                           Gluecron"). Must be on origin/main; unset = the
#                           old behaviour, origin/main.
#
# Exit codes — distinct per refusal, because the box reports only
# "deploy-on-box.sh exited N" to /api/platform-status (lastPullDeploy.reason)
# and the journal is reachable only on the box. With every refusal at 1, 464
# consecutive failures (2026-10-02 → 03) could not be told apart from outside.
#   0   deployed, or already current
#   3   post-deploy smoke: a probed route did not return 200
#   10  the checkout is not on main (branch guard)
#   11  tracked files changed on the box that this script did not change
#   12  a `next build` is still running after the wait
#   13  `systemctl list-unit-files` failed — restart unit unknown
#   14  PULL_DEPLOY_TARGET_COMMIT is not on origin/main (pinned-commit refusal)
#   15  the build stamped a different commit into build-info.json than the
#       checkout it built (the server would report the wrong commit) — not swapped
#   16  health: after the restart the public /api/platform-status still does not
#       report the deployed commit — the old process is serving
#   17  toolchain: the box's Node is older than website/package.json engines.node,
#       or the Node, the package.json or a PRESENT engines.node cannot be read
#       — nothing was installed or built. A MISSING engines.node (every commit
#       before PR 7013) is not a refusal: see "The toolchain marker".
#   18  busy: another deploy holds the deploy lock and did not release it
#       within DEPLOY_LOCK_WAIT seconds. Nothing was touched; it is not a
#       build failure ("The deploy lock" below).
#   19  migrate NOT CHECKED: no DATABASE_URL in the box's env files, or the
#       read-only plan could not read the migration ledger (unreachable database,
#       checksum drift, unreadable migrations directory), for the product schema
#       or for the admin console's ledger. Built, NOT swapped,
#       NOT restarted: the old build keeps serving ("The migrate step" below).
#   20  migrate snapshot failed: pg_dump missing or older than a non-Neon server,
#       the dump failed or timed out, or `pg_restore --list` of it listed nothing.
#       (Older pg_dump on a Neon host is not a failure: a point-in-time restore
#       point is recorded instead.) The operator override file clears 19/20/21 once. Nothing was applied; not
#       swapped, not restarted.
#   21  migrate apply failed: `node scripts/db-migrate.js` (schema, or `--console`) exited non-zero (the
#       failing migration is named in the log; its transaction rolled back). Not
#       swapped, not restarted.
#   other  the failing command's own status (git 128, npm/next build 1, …)
#
# Step markers. An exit code says THAT a step failed, not WHICH one: on
# 2026-10-25 the box reported only "deploy-on-box.sh exited 1" for a build
# that succeeds everywhere else, and nobody outside the box could tell npm
# install from next build. Every phase below starts with `step <name>`, which
# prints one line, `[deploy] step: <name>`. pull-deploy.sh captures this
# script's output, takes the LAST marker as the failing step and the lines
# after it as that step's output (scripts/deploy/deploy-log-tail.js — the step
# names are an allowlist there; tests/pull-deploy.test.js
# keeps the two lists equal).
#
# The migrate step (ADR-003 stage 3; Craig 2026-11-06). After a successful build and
# BEFORE the swap and restart, the database is brought to the head of
# website/migrations/schema/: plan (read-only, one query); if nothing is pending
# log "migrate: current at N" and go on; otherwise snapshot with `pg_dump -Fc`
# into $GATETEST_PRE_MIGRATE_DIR (default /var/lib/gatetest/pre-migrate, mode 700,
# files 600, verified, newest 5 kept), then apply. The admin console's own files
# (website/migrations/*.sql, ledger control_migrations; ADR-015 section 8.4) are
# planned the same way (`db-migrate.js --console --plan`, before any apply), share
# the ONE snapshot taken when either runner has pending files, and are applied
# after the schema (`db-migrate.js --console`). A failure at any point exits
# 19/20/21 with the old build still serving. Migrations are additive (expand
# first), so the OLD build also runs against the NEW schema: that is what makes a
# deploy that fails after the migrate (health, exit 16) safe. The URL is read from
# the same env files the web unit loads and handed to node by environment only,
# never on a command line. docs/deploy/PULL-DEPLOY.md "The migrate step".
#
# The built-commit marker. A successful build writes the commit it built to
# GATETEST_BUILT_COMMIT inside the build directory, so the marker moves with
# the build through the swap: website/.next/GATETEST_BUILT_COMMIT names the
# commit of the build that is ON DISK to serve, which the checkout does not
# (the sync phase below resets the checkout BEFORE building, so a failed build
# leaves the checkout at the new commit and the old build in place).
#
# The toolchain marker (2026-10-25). The box builds with its own system Node,
# and nobody had measured which: that morning PR 6987 put a Node-22.15+
# generator in the prebuild and every deploy failed for an hour, while the
# repository declared only engines ">=20". The `toolchain` step prints
# `[deploy] toolchain: node <v>, npm <v>` (pull-deploy.sh reads that line for
# the status file, so a FAILED attempt still names the Node it ran) and
# refuses, exit 17, when that Node is older than website/package.json
# engines.node — before anything is installed or built. A successful build
# then writes GATETEST_BUILT_TOOLCHAIN (node=<v>, npm=<v>) beside
# GATETEST_BUILT_COMMIT, so the build on disk names what built it.
#
# A commit with NO engines.node (review of PR 7013). Every commit before PR
# 7013 has none, and refusing them blocked a rollback to any of them — a
# revert of 7013 on main, or a deploy pinned to an older commit. A MISSING
# floor prints `[deploy] toolchain: no engines.node in this commit — floor
# not checked` and continues (pull-deploy.sh records nodeFloor "unchecked").
# A PRESENT but malformed one, or a package.json that cannot be read, is
# still exit 17: that is a real config error, and the step stays fail-closed.
set -euo pipefail

APP_DIR="${GATETEST_APP_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)}"
cd "$APP_DIR"

step() { echo "[deploy] step: $1"; }

# --- The deploy lock. ONE lock for every path that runs this script: the timer
# (pull-deploy.sh holds it on fd 200 for its whole run and pipes this script
# in, so the fd is inherited) and a human running it directly (recovery, a
# rollback). Two `next build`s on one tree collide ("Another next build process
# is already running"), and that collision is what put a false failure into
# /api/platform-status on 2026-11-02. flock(2) locks die with their holder, so
# a crashed deploy never leaves a stale lock.
#   fd 200 open AND (pull-deploy.sh's PULL_DEPLOY_LOCK_HELD names this file, or
#     fd 200 is that file by inode: an older pull-deploy.sh exports no marker,
#     and Linux's /dev/fd answers the inode) -> the parent holds it; take nothing
#   otherwise wait up to DEPLOY_LOCK_WAIT seconds (default 900), then exit 18
#   no flock, or the lock file cannot be opened -> say so ("NOT CHECKED") and
#     go on: a dev machine has no flock, the box always has it
#   DEPLOY_LOCK_WAIT=0 (or any non-number) -> do not wait
DEPLOY_LOCK_FILE="${PULL_DEPLOY_LOCK:-/var/lock/gatetest-pull-deploy.lock}"
DEPLOY_LOCK_WAIT="${DEPLOY_LOCK_WAIT:-900}"
case "$DEPLOY_LOCK_WAIT" in ''|*[!0-9]*) DEPLOY_LOCK_WAIT=0 ;; esac
acquire_deploy_lock() {
  if [ -e /dev/fd/200 ] && { [ "${PULL_DEPLOY_LOCK_HELD:-}" = "$DEPLOY_LOCK_FILE" ] || [ /dev/fd/200 -ef "$DEPLOY_LOCK_FILE" ]; }; then
    echo "[deploy] lock: held by the calling pull-deploy run"
    return 0
  fi
  if ! command -v flock >/dev/null 2>&1; then
    echo "[deploy] lock: NOT CHECKED - flock is not installed, so a concurrent deploy would not be detected" >&2
    return 0
  fi
  if ! mkdir -p "$(dirname "$DEPLOY_LOCK_FILE")" 2>/dev/null || ! { exec 200>>"$DEPLOY_LOCK_FILE"; } 2>/dev/null; then
    echo "[deploy] lock: NOT CHECKED - cannot open $DEPLOY_LOCK_FILE, so a concurrent deploy would not be detected" >&2
    return 0
  fi
  if ! flock -n 200; then
    local holder=""
    if [ -r "$DEPLOY_LOCK_FILE.pid" ]; then holder="$(head -n1 "$DEPLOY_LOCK_FILE.pid" 2>/dev/null || true)"; fi
    echo "[deploy] lock: another deploy is running (pid ${holder:-unknown}); waiting up to ${DEPLOY_LOCK_WAIT}s"
    if ! flock -w "$DEPLOY_LOCK_WAIT" 200; then
      echo "[deploy] busy: another deploy is running (pid ${holder:-unknown}); gave up after ${DEPLOY_LOCK_WAIT}s - nothing was changed" >&2
      exit 18
    fi
  fi
  echo "$$" > "$DEPLOY_LOCK_FILE.pid" 2>/dev/null || true
  echo "[deploy] lock: acquired $DEPLOY_LOCK_FILE"
}
acquire_deploy_lock

# The commit the build in directory $1 was built from ("" when the build has
# no marker — a build from before the marker existed, or no build at all).
built_commit_of() {
  local v=""
  if [ -r "$1/GATETEST_BUILT_COMMIT" ]; then
    if ! v="$(head -n1 "$1/GATETEST_BUILT_COMMIT")"; then v=""; fi
  fi
  printf '%s' "$v"
}

# "X.Y.Z" (a leading v allowed) and nothing else — what `node --version`,
# `npm --version` and an engines floor of the form ">=X.Y.Z" give.
is_version() {
  [[ "${1#v}" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
}

# 0 when version $1 >= version $2 (both is_version), numerically per field.
version_at_least() {
  local a b i
  IFS=. read -r -a a <<< "${1#v}"
  IFS=. read -r -a b <<< "${2#v}"
  for i in 0 1 2; do
    if [ "$((10#${a[$i]}))" -gt "$((10#${b[$i]}))" ]; then return 0; fi
    if [ "$((10#${a[$i]}))" -lt "$((10#${b[$i]}))" ]; then return 1; fi
  done
  return 0
}

# The Node floor the website build declares: website/package.json
# engines.node, which must be exactly ">=X.Y.Z". Prints X.Y.Z; "absent" when
# the package.json is a readable object with no engines field, or an engines
# object with no node key; "" for anything else — a present engines.node of
# any other shape (null included), an engines that is not an object, or a
# package.json that is missing or not a JSON object. The toolchain step
# refuses on "" and warns on "absent".
node_floor() {
  local v=""
  if ! v="$(node -e 'const out = (s) => process.stdout.write(s); try { const p = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); const isObj = (o) => o !== null && typeof o === "object" && !Array.isArray(o); if (!isObj(p)) { out(""); } else if (!Object.prototype.hasOwnProperty.call(p, "engines")) { out("absent"); } else if (!isObj(p.engines)) { out(""); } else if (!Object.prototype.hasOwnProperty.call(p.engines, "node")) { out("absent"); } else { const e = p.engines.node; const m = typeof e === "string" ? /^>=\s*(\d+\.\d+\.\d+)$/.exec(e.trim()) : null; out(m ? m[1] : ""); } } catch { out(""); }' website/package.json)"; then v=""; fi
  printf '%s' "$v"
}

# The commit the public site reports serving ("" when it cannot be read).
# The same field, from the same endpoint, blue-green-restart.sh and
# switch-proxy.sh verify a cutover with — and the same public host they use
# (PULL_DEPLOY_PUBLIC_HOST), so the smoke below probes it too.
#
# What that field is: website/app/lib/engine-build.js reports GIT_COMMIT from
# the RUNNING process's environment when it is set and non-blank, else the
# commit the build's prebuild stamped into build-info.json. The web unit
# (scripts/deploy/systemd/gatetest-web@.service) loads website/.env.local and
# the admin secrets store's platform.env, so a non-blank GIT_COMMIT in either
# makes the site report that value whatever build it runs. Blue/green already
# refuses a cutover on that (it waits for the deployed commit on the new
# port), and so does the health step below; when it fails,
# runtime_commit_override names which of those files sets it (never the value).
PUBLIC_HOST="${PULL_DEPLOY_PUBLIC_HOST:-gatetest.io}"
HEALTH_URL="${GATETEST_HEALTH_URL:-https://${PUBLIC_HOST}/api/platform-status}"
# The FIRST "commit" key, as blue-green-restart.sh reads it — the top-level
# build stamp, never a nested object's. Parameter expansion, not a grep
# pipeline: a missing key must be "", never a pipefail exit.
served_commit() {
  local body="" rest=""
  if ! body="$(curl -s --max-time 15 "$HEALTH_URL")"; then body=""; fi
  rest="${body#*\"commit\":\"}"
  [ "$rest" != "$body" ] || return 0
  printf '%s' "${rest%%\"*}"
}

# The web unit's env files that assign a non-blank GIT_COMMIT (paths only).
runtime_commit_override() {
  local f found=""
  for f in website/.env.local "${GATETEST_UNIT_ENV_FILE:-/var/lib/gatetest/unit-env/platform.env}"; do
    [ -r "$f" ] || continue
    if grep -Eq '^[[:space:]]*(export[[:space:]]+)?GIT_COMMIT=[^[:space:]]' "$f"; then found="$found $f"; fi
  done
  printf '%s' "${found# }"
}

step sync

echo "[deploy] $(date -u +%FT%TZ) — deploying $(git rev-parse --abbrev-ref HEAD) in $APP_DIR"

# Refuse to clobber uncommitted changes on the box — a box should never have
# any a HUMAN made. But THIS SCRIPT makes some every time it runs: `npm install`
# rewrites package-lock.json, and the website `prebuild` regenerates the tracked
# build-info.json to stamp the git SHA. Both happen AFTER the check below, so
# the second deploy on any box hit "uncommitted changes — resolve manually
# first" and refused to run. The guard made the script single-use, which is a
# large part of why /opt/gatetest sat at a July 31 checkout serving a July 29
# build: the automated path had locked itself out and every later deploy was a
# manual one that nobody did.
#
# So: ignore the files this script is known to dirty. `git reset --hard` below
# discards them anyway — they were never at risk. Anything else still blocks.
# Every file the website `prebuild` writes belongs here — tests/deploy-self-dirtied.test.js
# derives that list from website/package.json and fails when one is missing. It
# happened once already: Move 39 (2026-09-05) added generate-changelog.js to the
# prebuild, changelog.json was not listed, and the next five deploys refused
# themselves while production sat 85 commits behind main.
# Production only ever deploys main. On 2026-09-15 the box was switched to a
# feature branch (jarvis/fix-874) and sat there 127 commits behind while every
# deploy refused on the dirty tree; `git reset --hard origin/main` below would
# have silently moved that branch onto main and hidden the switch. Refuse as
# loudly as the dirty-tree guard does, and say what to run.
# Opt-in recovery — DEPLOY_RECOVER=1, set only by a manual "Run workflow" with
# the recover box ticked (never by a push). Issue #542: the box sat on a feature
# branch with hand edits for days, 205 commits behind, because both guards below
# refuse (correctly) and the only fix was a human on SSH. Recovery never deletes
# anything: tracked edits are copied to a patch file, everything (untracked
# included) goes into a named stash, the old branch is left where it was, and
# only then does the checkout move to main. The guards below still run after it.
# A recovery request committed to main. The pull timer has no way to pass
# DEPLOY_RECOVER (SSH is closed by design since 2026-09-16), so the one
# deliberate, reviewed channel to the box is main itself:
# scripts/deploy/RECOVER_REQUEST holding `from=<sha>`, the box commit a human
# authorises recovering FROM. It applies only while this checkout's HEAD is
# exactly that commit, so it is inert everywhere else and goes inert as soon
# as the box moves. Recovery below never deletes anything.
RECOVER_REQUEST_FILE="scripts/deploy/RECOVER_REQUEST"
if [ "${DEPLOY_RECOVER:-0}" != "1" ] && REQ="$(git show "origin/main:$RECOVER_REQUEST_FILE" 2>/dev/null)"; then
  REQ_FROM="$(printf '%s\n' "$REQ" | sed -n 's/^from=\([0-9a-f]\{7,40\}\)[[:space:]]*$/\1/p' | head -n1)"
  REQ_SHA=""
  if [ -n "$REQ_FROM" ]; then
    if ! REQ_SHA="$(git rev-parse --verify -q "${REQ_FROM}^{commit}")"; then REQ_SHA=""; fi
  fi
  if [ -n "$REQ_SHA" ] && [ "$REQ_SHA" = "$(git rev-parse HEAD)" ]; then
    echo "[deploy] RECOVER: requested by $RECOVER_REQUEST_FILE on origin/main for this box's HEAD ${REQ_SHA:0:12}"
    DEPLOY_RECOVER=1
  else
    echo "[deploy] $RECOVER_REQUEST_FILE on origin/main names ${REQ_FROM:-no valid from=<sha>}, not this box's HEAD — ignored"
  fi
fi
if [ "${DEPLOY_RECOVER:-0}" = "1" ]; then
  R_BRANCH="$(git rev-parse --abbrev-ref HEAD)"
  R_HEAD="$(git rev-parse --short HEAD)"
  R_DIRTY="$(git status --porcelain)"
  if [ "$R_BRANCH" != "main" ] || [ -n "$R_DIRTY" ]; then
    R_TAG="deploy-recover-$(date -u +%Y%m%dT%H%M%SZ)"
    echo "[deploy] RECOVER: box is on '$R_BRANCH' at $R_HEAD; changed paths:"
    printf '%s\n' "${R_DIRTY:-  (none)}"
    if [ -n "$R_DIRTY" ]; then
      # GATETEST_RECOVER_DIR: a persistent, root/owner-only directory. Default
      # /var/tmp keeps box 161 as it was; the own box (infra/systemd/
      # gatetest-pull-deploy.service.d-10-own-box.conf) sets /var/lib/gatetest/recover
      # because its unit has a PrivateTmp that discards /var/tmp at exit.
      R_DIR="${GATETEST_RECOVER_DIR:-/var/tmp}"
      if [ "$R_DIR" != "/var/tmp" ]; then ( umask 077; mkdir -p "$R_DIR" ) && chmod 0700 "$R_DIR"; fi
      if git diff HEAD > "$R_DIR/$R_TAG.patch"; then
        echo "[deploy] RECOVER: tracked edits copied to $R_DIR/$R_TAG.patch"
      else
        echo "[deploy] RECOVER: could not write the patch copy — the stash below is the only record" >&2
      fi
      git stash push -u -m "$R_TAG"
      echo "[deploy] RECOVER: stashed as '$R_TAG' — restore with: git stash list, then git stash apply <ref>"
    fi
    if [ "$R_BRANCH" != "main" ]; then
      git fetch origin main
      if git show-ref --verify --quiet refs/heads/main; then
        git checkout main
      else
        git checkout -b main origin/main
      fi
      echo "[deploy] RECOVER: switched from '$R_BRANCH' ($R_HEAD) to main — the old branch is untouched"
    fi
  else
    echo "[deploy] RECOVER: requested, but the box is already clean on main — nothing to recover"
  fi
fi
# What a refusal says about the box, for the status line (pull-deploy.sh reads
# the LAST `[deploy] refused:` line and /api/platform-status serves it): names
# only, never contents. Each name is checked against a safe path charset and
# length; one that fails is shown as (unsafe-name), never echoed. At most five
# are listed, the rest counted ("+N more"). 2026-11-02: 50 refusals read only
# "exited 11 at step sync" and nobody without a shell could say which files.
refusal_names() {
  local f n=0 more=0 out=""
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    n=$((n + 1))
    if [ "$n" -gt 5 ]; then more=$((more + 1)); continue; fi
    if [ "${#f}" -gt 120 ] || ! [[ "$f" =~ ^[A-Za-z0-9._/@+-]+$ ]]; then f='(unsafe-name)'; fi
    out="${out:+$out, }$f"
  done
  if [ "$more" -gt 0 ]; then out="$out, +$more more"; fi
  printf '%s' "$out"
}
BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [ "$BRANCH" != "main" ]; then
  echo "[deploy] ERROR: $APP_DIR is on branch '$BRANCH', not main — production deploys main only." >&2
  echo "[deploy]        Save any hand edits first (git stash push -u -m box-edits-$(date -u +%F), then re-apply them in a PR)," >&2
  echo "[deploy]        then: cd $APP_DIR && git checkout main && re-run the Deploy workflow." >&2
  echo "[deploy] refused: wrong branch: $(printf '%s\n' "$BRANCH" | refusal_names)"
  exit 10
fi
SELF_DIRTIED='package-lock.json website/app/data/build-info.json website/app/data/changelog.json website/app/data/fp-ledger-stats.json website/package-lock.json'
# core.fileMode=false: a mode-only change (an installer's chmod 755 on a file
# the repo tracks as 644) is not an edit of content, and `git reset --hard`
# below restores the committed mode. It used to block the deploy forever.
UNEXPECTED="$(git -c core.fileMode=false status --porcelain --untracked-files=no | awk '{print $2}' | while read -r f; do
  case " $SELF_DIRTIED " in (*" $f "*) ;; (*) echo "$f" ;; esac
done)"
if [ -n "$UNEXPECTED" ]; then
  echo "[deploy] ERROR: unexpected uncommitted changes on the box — resolve manually first." >&2
  echo "$UNEXPECTED" >&2
  echo "[deploy] refused: unexpected tracked changes: $(printf '%s\n' "$UNEXPECTED" | refusal_names)"
  exit 11
fi

BEFORE=$(git rev-parse HEAD)
git fetch origin main
# A pinned target (pull-deploy.sh, Gluecron origin) is the commit whose CI run
# was just checked. Without the pin, main moving between that check and this
# fetch would deploy a commit nobody checked. The pin must still be on
# origin/main, so it can never deploy something main does not contain.
DEPLOY_TARGET="origin/main"
if [ -n "${PULL_DEPLOY_TARGET_COMMIT:-}" ]; then
  if ! git merge-base --is-ancestor "$PULL_DEPLOY_TARGET_COMMIT" origin/main 2>/dev/null; then
    echo "[deploy] ERROR: PULL_DEPLOY_TARGET_COMMIT=$PULL_DEPLOY_TARGET_COMMIT is not on origin/main — refusing to deploy it." >&2
    exit 14
  fi
  DEPLOY_TARGET="$PULL_DEPLOY_TARGET_COMMIT"
  echo "[deploy] deploying the checked commit $DEPLOY_TARGET (origin/main is $(git rev-parse origin/main))"
fi
git reset --hard "$DEPLOY_TARGET"
AFTER=$(git rev-parse HEAD)
# --- end of sync phase --- (tests/deploy-recover.test.js runs the script up to this line)

# "Already at $AFTER" is a fact about the checkout, not about what serves.
# Nothing to do only when the build on disk AND the live site are both
# $AFTER. 2026-10-25: the sync above moved the checkout to 0a6a5327, the build
# failed, and every later tick read checkout == target as "up to date" while
# production kept serving 4f023df4.
if [ "$BEFORE" = "$AFTER" ]; then
  ON_DISK="$(built_commit_of website/.next)"
  if [ "${1:-}" = "--force-build" ]; then
    echo "[deploy] already at $AFTER — rebuilding on request (--force-build)"
  elif [ ! -f website/.next/BUILD_ID ]; then
    # #723: a current checkout with no build on disk is not "nothing to do" —
    # the running process is serving without its files.
    echo "[deploy] already at $AFTER but no production build on disk (website/.next/BUILD_ID missing) — rebuilding"
  elif [ "$ON_DISK" != "$AFTER" ]; then
    echo "[deploy] checkout is at $AFTER but the build on disk is from ${ON_DISK:-an unmarked older build} — rebuilding"
  elif [ "$(served_commit)" != "$AFTER" ]; then
    echo "[deploy] the build on disk is $AFTER but $HEALTH_URL does not report it — rebuilding and restarting"
  else
    echo "[deploy] already at $AFTER, built and serving — nothing to do (use --force-build to rebuild anyway)"
    exit 0
  fi
fi

echo "[deploy] $BEFORE -> $AFTER"

# The toolchain (header: "The toolchain marker"). Measured on this box, at
# this build, and checked against the floor the checkout just synced to —
# the commit being built declares what it needs. Why 20.9.0 today: see the
# "The build's Node floor" in docs/deploy/PULL-DEPLOY.md.
step toolchain
BUILD_NODE=""
BUILD_NPM=""
if command -v node >/dev/null 2>&1; then
  if ! BUILD_NODE="$(node --version)"; then BUILD_NODE=""; fi
fi
if command -v npm >/dev/null 2>&1; then
  if ! BUILD_NPM="$(npm --version)"; then BUILD_NPM=""; fi
fi
echo "[deploy] toolchain: node ${BUILD_NODE:-none}, npm ${BUILD_NPM:-none}"
NODE_FLOOR="$(node_floor)"
if ! is_version "$BUILD_NODE"; then
  echo "[deploy] ERROR: toolchain: cannot read this box's Node version ('node --version' gave '${BUILD_NODE}') — not building" >&2
  exit 17
fi
if [ "$NODE_FLOOR" = "absent" ]; then
  # A commit from before PR 7013 (header, "A commit with NO engines.node").
  # pull-deploy.sh reads this exact line (status nodeFloor "unchecked").
  echo "[deploy] toolchain: no engines.node in this commit — floor not checked"
else
  if ! is_version "$NODE_FLOOR"; then
    echo "[deploy] ERROR: toolchain: website/package.json declares no engines.node of the form \">=X.Y.Z\" — the build's Node floor is unknown; not building" >&2
    exit 17
  fi
  if ! version_at_least "$BUILD_NODE" "$NODE_FLOOR"; then
    echo "[deploy] ERROR: toolchain: this box builds with Node $BUILD_NODE but website/package.json requires Node >=$NODE_FLOOR — install a newer Node on the box; nothing was installed or built" >&2
    exit 17
  fi
  echo "[deploy] toolchain: Node $BUILD_NODE meets the build's floor >=$NODE_FLOOR"
fi

# A hung `next build` must not block every future deploy. Next 16 takes an
# OS-level exclusive lock on website/.next/lock through its native binding
# (build/index.js → Lockfile.acquireWithRetriesOrExit); the lock is held by a
# LIVE process, so a build that hangs (or is orphaned when an SSH session
# drops) holds it forever and every later deploy dies six seconds in with
# "Another next build process is already running" — 2026-09-10, twice
# (1b1ad5db, 3a831a84). Policy: a build younger than BUILD_GRACE_S is a real
# concurrent build → wait for it; older than that it is hung → kill it and
# proceed. Deploy builds on this box finish in well under ten minutes.
step build-lock
BUILD_GRACE_S="${GATETEST_BUILD_GRACE_S:-900}"
for _ in $(seq 1 60); do
  hung=0; young=0
  for pid in $(pgrep -f "next build" 2>/dev/null || true); do
    [ "$pid" = "$$" ] && continue
    age=$(ps -o etimes= -p "$pid" 2>/dev/null | tr -d ' ' || echo 0)
    if [ "${age:-0}" -gt "$BUILD_GRACE_S" ]; then
      echo "[deploy] killing hung next build pid $pid (running ${age}s > ${BUILD_GRACE_S}s)"
      # gatetest:swallow-ok reason="best-effort kill of a build we have already decided is hung: the pid can exit between pgrep and kill, and a missing process is the outcome we want; the deploy must not abort because the cleanup found nothing to clean"
      kill "$pid" 2>/dev/null || true; sleep 2; kill -9 "$pid" 2>/dev/null || true
      hung=1
    else
      young=1
    fi
  done
  [ "$young" = 1 ] || break
  echo "[deploy] another next build is in progress — waiting 10s for it to finish"
  sleep 10
done
if pgrep -f "next build" >/dev/null 2>&1; then
  echo "[deploy] ERROR: a next build is still running after waiting — not starting a second one" >&2
  pgrep -af "next build" >&2 || true
  exit 12
fi

step npm-install-root
npm install --no-audit --no-fund
# The `prebuild` script MUST run — it stamps the real git SHA into
# build-info.json, which is what /api/platform-status reports. A bare
# `next build` skips it, so the site would serve NEW code while still
# reporting the OLD commit: the deploy looks like it never happened, and the
# production-drift check in deploy-box.yml is reading that same field.
# (CLAUDE.md quality bar #12; docs/deploy/VAPRON-DEPLOY.md §1.) It runs as its
# own step (`npm run prebuild`) so a failing generator is reported as
# "prebuild", not "build"; the build then runs with --ignore-scripts, which
# for `npm run` skips only the pre/post hooks, so prebuild runs exactly once.
# Stale dev-server output breaks the production build's type check: a
# `next dev` run on the box leaves .next/dev/types/validator.ts naming routes
# that may no longer exist (2026-09-23: app/preview/* after #719), and
# `next build` type-checks it. Every build failed the same way for a day
# while the running process served without its files. Clear the dev and
# typegen output before building; the production build recreates .next/types.
#
# Build into a STAGING directory, never into the .next the running server is
# serving from. Building in place replaced .next/static under the live
# process: every /_next/static chunk answered HTTP 500 for the length of the
# build, on every deploy (2026-10-04: a live crawl hit 31 of them mid-deploy;
# reproduced locally, 58 of 60 seconds of an in-place build). The swap below
# is two renames; the restart follows immediately.
rm -rf website/.next/dev website/.next/types website/.next-staging
step npm-install-website
(cd website && npm install --no-audit --no-fund)
# ADR-007 secrets migration (one time per box, marker-guarded). Moves any
# secrets still in the legacy /var/lib/gatetest/unit-env/tallrig.env into
# GateTest's own vault BEFORE anything stops reading that file. Three states,
# never silent: exit 0 = done / nothing to import / imported (the retired pull
# units are then switched off); exit 2 = NOT CHECKED (the web unit keeps
# loading tallrig.env, so no secret is lost; the deploy continues and the next
# one retries). The importer prints names and counts only, never a value.
IMPORT_RC=0
node scripts/deploy/import-tallrig-env.js || IMPORT_RC=$?
if [ "$IMPORT_RC" -eq 0 ]; then
  # Switch the retired pull off AND delete its installed units: the installed
  # web unit still Wants= the service, which would otherwise pull again and
  # re-create tallrig.env at the next restart.
  systemctl disable --now gatetest-env-pull.timer gatetest-env-pull.path 2>/dev/null || true
  rm -f /etc/systemd/system/gatetest-env-pull.service /etc/systemd/system/gatetest-env-pull.timer /etc/systemd/system/gatetest-env-pull.path
  systemctl daemon-reload || echo "[deploy] WARNING: systemctl daemon-reload failed after removing the retired pull units" >&2
elif [ "$IMPORT_RC" -ne 0 ]; then
  echo "[deploy] WARNING: secrets import NOT CHECKED (exit $IMPORT_RC) - tallrig.env stays in place and keeps loading; fix the reason printed above" >&2
fi
step prebuild
(cd website && npm run prebuild)
step build
(cd website && NEXT_DIST_DIR=.next-staging npm run build --ignore-scripts)
if [ ! -f website/.next-staging/BUILD_ID ]; then
  echo "[deploy] ERROR: the build reported success but wrote no website/.next-staging/BUILD_ID — not swapping" >&2
  exit 1
fi
# Mark the build with the commit it was built from — the commit the server
# will REPORT, read from the build-info.json this build's prebuild just
# stamped (the one definition, app/lib/engine-build.js), and refused unless it
# is the checkout's own commit. Written only now, after a successful build, so
# a build that failed never carries a marker.
STAMPED="$(node -e 'process.stdout.write(String(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).commit || ""))' website/app/data/build-info.json)"
if [ "$STAMPED" != "$AFTER" ]; then
  echo "[deploy] ERROR: the build stamped commit '${STAMPED}' into website/app/data/build-info.json but the checkout is $AFTER — the server would report the wrong commit; not swapping" >&2
  exit 15
fi
printf '%s\n' "$AFTER" > website/.next-staging/GATETEST_BUILT_COMMIT
printf 'node=%s\nnpm=%s\n' "$BUILD_NODE" "$BUILD_NPM" > website/.next-staging/GATETEST_BUILT_TOOLCHAIN
step migrate
# The newest assignment wins, as in the web unit (.env.local, then platform.env).
env_value() {
  [ -r "$1" ] || return 0
  local line
  if line="$(grep -E "^(export[[:space:]]+)?$2=" "$1" | tail -n1)" && [ -n "$line" ]; then
    printf '%s\n' "$line" | sed -E "s/^(export[[:space:]]+)?$2=//; s/^\"(.*)\"\$/\1/; s/^'(.*)'\$/\1/"
  fi
}
# Print command output with the URL (and nothing else) redacted.
say() { printf '%s\n' "${1//"$MIGRATE_URL"/[redacted]}"; }
# The operator override (recovery for exits 19, 20 and 21). A file
# $GATETEST_MIGRATE_OVERRIDE (default /var/lib/gatetest/migrate-override) whose first
# word is `skip-snapshot` (apply without a snapshot) or `skip-migrate` (skip the whole
# step; the old schema stays), then a free-text reason, REQUIRED (an empty reason is
# refused). Honoured only for a regular file owned by root or the deploy user that is
# not world-writable; anything else is ignored and the reason printed. It applies
# ONCE: it is deleted as soon as it is read. The audit line goes to the log and
# pull-deploy.sh copies it into the last-deploy status JSON (migrateOverride) from
# the file named by $GATETEST_OVERRIDE_RECORD, not from this log (build output could spoof a log line).
file_owner_and_mode() {
  local out
  if out="$(stat -c '%u %a' "$1" 2>/dev/null)"; then printf '%s' "$out"; elif out="$(stat -f '%u %Lp' "$1" 2>/dev/null)"; then printf '%s' "$out"; fi
}
OVERRIDE_MODE=""
OVERRIDE_FILE="${GATETEST_MIGRATE_OVERRIDE:-/var/lib/gatetest/migrate-override}"
if [ -e "$OVERRIDE_FILE" ] || [ -L "$OVERRIDE_FILE" ]; then
  OV_FACTS="$(file_owner_and_mode "$OVERRIDE_FILE")"
  OV_UID="${OV_FACTS%% *}"
  OV_PERM="${OV_FACTS##* }"
  if [ -L "$OVERRIDE_FILE" ] || [ ! -f "$OVERRIDE_FILE" ]; then
    echo "[deploy] migrate: override file $OVERRIDE_FILE ignored - not a regular file" >&2
  elif [ -z "$OV_FACTS" ] || { [ "$OV_UID" != "0" ] && [ "$OV_UID" != "$(id -u)" ]; }; then
    echo "[deploy] migrate: override file $OVERRIDE_FILE ignored - owner uid ${OV_UID:-unknown} is neither root nor the deploy user" >&2
  elif [ $(( 8#${OV_PERM:-777} & 2 )) -ne 0 ]; then
    echo "[deploy] migrate: override file $OVERRIDE_FILE ignored - it is world-writable (mode $OV_PERM)" >&2
  else
    OV_FIRST="$(head -n1 "$OVERRIDE_FILE" | tr -d '\r')"
    OV_WORD="${OV_FIRST%%[[:space:]]*}"
    OV_REASON="$( { printf '%s\n' "${OV_FIRST#"$OV_WORD"}"; tail -n +2 "$OVERRIDE_FILE"; } | tr '\r\n' '  ' | tr -c 'A-Za-z0-9 .,:;_/@()#=+-' '?' | sed -E 's/^ +//; s/ +$//; s/ +/ /g' | cut -c1-200)"
    case "$OV_WORD" in
      skip-snapshot|skip-migrate)
        if [ -z "$OV_REASON" ]; then
          echo "[deploy] migrate: override file $OVERRIDE_FILE ignored - $OV_WORD needs a free-text reason after it (an empty reason is refused); the file is left in place" >&2
        else
          OVERRIDE_MODE="$OV_WORD"
          rm -f "$OVERRIDE_FILE" || echo "[deploy] migrate: WARNING could not delete $OVERRIDE_FILE - remove it by hand or it applies again" >&2
          echo "[deploy] migrate: OVERRIDE $OVERRIDE_MODE by operator file: $OV_REASON"
          if [ -n "${GATETEST_OVERRIDE_RECORD:-}" ]; then
            printf '%s: %s\n' "$OVERRIDE_MODE" "$OV_REASON" > "$GATETEST_OVERRIDE_RECORD" || echo "[deploy] migrate: WARNING could not write the override record $GATETEST_OVERRIDE_RECORD" >&2
          fi
        fi ;;
      *) echo "[deploy] migrate: override file $OVERRIDE_FILE ignored - first word must be skip-snapshot or skip-migrate" >&2 ;;
    esac
  fi
fi
if [ "$OVERRIDE_MODE" = "skip-migrate" ]; then
  echo "[deploy] migrate: skipped by override - the schema was not compared or changed; the old schema stays"
elif [ ! -f scripts/db-migrate.js ]; then
  echo "[deploy] migrate: NOT CHECKED - this commit has no scripts/db-migrate.js (it predates ADR-003); schema left as is"
else
  MIGRATE_URL=""
  for f in website/.env.local "${GATETEST_UNIT_ENV_FILE:-/var/lib/gatetest/unit-env/platform.env}"; do
    v="$(env_value "$f" DATABASE_URL)"
    if [ -n "$v" ]; then MIGRATE_URL="$v"; fi
  done
  if [ -z "$MIGRATE_URL" ]; then MIGRATE_URL="${DATABASE_URL:-}"; fi
  if [ -z "$MIGRATE_URL" ]; then
    echo "[deploy] ERROR: migrate NOT CHECKED - no DATABASE_URL in website/.env.local, the platform.env vault file or the environment; the schema was not compared, nothing is swapped or restarted" >&2
    exit 19
  fi
  PLAN_RC=0
  PLAN_OUT="$( (export DATABASE_URL="$MIGRATE_URL"; node scripts/db-migrate.js --plan) 2>&1 )" || PLAN_RC=$?
  say "$PLAN_OUT"
  if [ "$PLAN_RC" -ne 0 ]; then
    echo "[deploy] ERROR: migrate NOT CHECKED - the plan could not read the migration ledger (exit $PLAN_RC); nothing is swapped or restarted, the old build keeps serving" >&2
    exit 19
  fi
  MIG_FROM="$(printf '%s' "$PLAN_OUT" | sed -nE 's/.*current=([0-9]+).*/\1/p' | head -n1)"
  MIG_TO="$(printf '%s' "$PLAN_OUT" | sed -nE 's/.*latest=([0-9]+).*/\1/p' | head -n1)"
  MIG_PENDING="$(printf '%s' "$PLAN_OUT" | sed -nE 's/.*pending=([0-9]+).*/\1/p' | head -n1)"
  if [ -z "$MIG_FROM" ] || [ -z "$MIG_TO" ] || [ -z "$MIG_PENDING" ]; then
    echo "[deploy] ERROR: migrate NOT CHECKED - the plan printed no current/latest/pending; nothing is swapped or restarted" >&2
    exit 19
  fi
  # The admin console's own migrations (ADR-015 section 8.4): website/migrations/*.sql against the
  # control_migrations ledger. Planned read-only here, before anything is applied, so a ledger that
  # cannot be read or an applied file that changed stops the deploy exactly as the schema plan does.
  # Only when THIS checkout's db-migrate.js knows the flag. The file being deployed is the file that
  # will run, and a script that supports `--console` names it in its own argument handling, so the
  # grep cannot say yes for a script that would treat `--console --plan` as the schema plan. A
  # commit older than this step (a rollback) takes the same road as one with no db-migrate.js at all.
  CON_PENDING=0
  CON_CURRENT="n/a"
  CON_LATEST="n/a"
  CON_FIRST=""
  CON_SUPPORTED=0
  if grep -q -- '--console' scripts/db-migrate.js; then CON_SUPPORTED=1; fi
  if [ "$CON_SUPPORTED" -eq 1 ]; then
    CPLAN_RC=0
    CPLAN_OUT="$( (export DATABASE_URL="$MIGRATE_URL"; node scripts/db-migrate.js --console --plan) 2>&1 )" || CPLAN_RC=$?
    say "$CPLAN_OUT"
    if [ "$CPLAN_RC" -ne 0 ]; then
      echo "[deploy] ERROR: migrate NOT CHECKED - the console plan could not compare (exit $CPLAN_RC; an unreadable ledger or a changed applied file, named above); nothing is applied, swapped or restarted, the old build keeps serving" >&2
      exit 19
    fi
    CON_LINE="$(printf '%s\n' "$CPLAN_OUT" | grep -E 'db:migrate console plan (CURRENT|PENDING):' | head -n1)" || CON_LINE=""
    CON_CURRENT="$(printf '%s' "$CON_LINE" | sed -nE 's/.*current=([^ ]+).*/\1/p')"
    CON_LATEST="$(printf '%s' "$CON_LINE" | sed -nE 's/.*latest=([^ ]+).*/\1/p')"
    CON_PENDING="$(printf '%s' "$CON_LINE" | sed -nE 's/.*pending=([0-9]+).*/\1/p')"
    CON_FIRST="$(printf '%s' "$CON_LINE" | sed -nE 's/.*pending=[0-9]+ \(([^,)]*).*/\1/p')"
    if [ -z "$CON_CURRENT" ] || [ -z "$CON_LATEST" ] || [ -z "$CON_PENDING" ]; then
      echo "[deploy] ERROR: migrate NOT CHECKED - the console plan printed no current/latest/pending; nothing is applied, swapped or restarted" >&2
      exit 19
    fi
  else
    echo "[deploy] migrate(console): NOT CHECKED - this commit's db-migrate.js predates --console; the console ledger is left as is"
  fi
  if [ "$((MIG_PENDING + CON_PENDING))" -eq 0 ]; then
    echo "[deploy] migrate: current at $MIG_FROM"
    if [ "$CON_SUPPORTED" -eq 1 ]; then echo "[deploy] migrate(console): current at $CON_CURRENT"; fi
  else
    if [ "$CON_PENDING" -gt 0 ]; then
      echo "[deploy] migrate(console): $CON_PENDING pending (first $CON_FIRST; latest $CON_LATEST)"
    fi
    if [ "$OVERRIDE_MODE" = "skip-snapshot" ]; then
      echo "[deploy] migrate: $MIG_PENDING pending ($MIG_FROM -> $MIG_TO), console $CON_PENDING pending; snapshot SKIPPED by override"
    else
      echo "[deploy] migrate: $MIG_PENDING pending ($MIG_FROM -> $MIG_TO), console $CON_PENDING pending; snapshot first"
      SNAP_RC=0
      SNAP_OUT="$( (export DATABASE_URL="$MIGRATE_URL"; node scripts/db-migrate.js --snapshot "${GATETEST_PRE_MIGRATE_DIR:-/var/lib/gatetest/pre-migrate}" --from "$MIG_FROM" --to "$MIG_TO") 2>&1 )" || SNAP_RC=$?
      say "$SNAP_OUT"
      case "$SNAP_OUT" in
        *"snapshot = Neon point-in-time restore point"*)
          echo "[deploy] migrate: UNVERIFIED - the snapshot is only a Neon point-in-time record; nothing reads it back or restores from it, so it is not a verified backup" ;;
      esac
      if [ "$SNAP_RC" -ne 0 ]; then
        echo "[deploy] ERROR: migrate snapshot failed (exit $SNAP_RC) - nothing was applied; nothing is swapped or restarted, the old build keeps serving. Recovery: docs/deploy/PULL-DEPLOY.md \"The operator override\"" >&2
        exit 20
      fi
    fi
    if [ "$MIG_PENDING" -gt 0 ]; then
      APPLY_RC=0
      APPLY_OUT="$( (export DATABASE_URL="$MIGRATE_URL"; node scripts/db-migrate.js) 2>&1 )" || APPLY_RC=$?
      say "$APPLY_OUT"
      if [ "$APPLY_RC" -ne 0 ]; then
        echo "[deploy] ERROR: migrate apply failed (exit $APPLY_RC) - the failing migration is named above and its transaction rolled back; the snapshot is in ${GATETEST_PRE_MIGRATE_DIR:-/var/lib/gatetest/pre-migrate}; nothing is swapped or restarted, the old build keeps serving" >&2
        exit 21
      fi
      echo "[deploy] migrate: applied, schema now at $MIG_TO"
    fi
    if [ "$CON_PENDING" -gt 0 ]; then
      CAPPLY_RC=0
      CAPPLY_OUT="$( (export DATABASE_URL="$MIGRATE_URL"; node scripts/db-migrate.js --console) 2>&1 )" || CAPPLY_RC=$?
      say "$CAPPLY_OUT"
      if [ "$CAPPLY_RC" -ne 0 ]; then
        echo "[deploy] ERROR: migrate(console) apply failed (exit $CAPPLY_RC) - the failing migration is named above and its transaction rolled back; the snapshot is in ${GATETEST_PRE_MIGRATE_DIR:-/var/lib/gatetest/pre-migrate}; nothing is swapped or restarted, the old build keeps serving and scanning" >&2
        exit 21
      fi
      echo "[deploy] migrate(console): applied, console now at $CON_LATEST"
    fi
  fi
fi
step swap
# Keep the previous build's hashed static files in the new one: a page the
# old process rendered (or a tab left open across the deploy) still asks for
# its own chunk names, and hashed names never collide. -n never overwrites.
# -p keeps each file's age, so carried-over chunks a week old are dropped
# rather than copied forward by every deploy for ever.
# (A loop, not `cp -n`: its no-clobber behaviour is changing across
# coreutils releases and it warns about it on stderr.)
if [ -d website/.next/static ]; then
  (cd website/.next/static && find . -type f) | while IFS= read -r f; do
    dest="website/.next-staging/static/$f"
    [ -e "$dest" ] && continue
    mkdir -p "$(dirname "$dest")"
    cp -p "website/.next/static/$f" "$dest"
  done
  find website/.next-staging/static -type f -mtime +7 -delete
fi
rm -rf website/.next-prev
if [ -d website/.next ]; then mv website/.next website/.next-prev; fi
mv website/.next-staging website/.next

# Let the hosted scans that are running finish before the restart kills them (2026-11-20: every
# deploy threw away the 1-2 scans in flight, 4-5 min of work each). deploy-drain.js sets the drain
# flag (the tick then claims nothing new), waits until none is running, hard cap 300 s, and ALWAYS
# returns: a probe that cannot count says NOT CHECKED and the restart goes ahead. The trap clears
# the flag however this script ends; it is also cleared right after the restart, and a flag the
# trap never got to run for expires by itself (scan-drain.js, 360 s). docs/deploy/PULL-DEPLOY.md.
DRAIN_JS="scripts/deploy/deploy-drain.js"
drain_clear() { if [ -f "$DRAIN_JS" ]; then node "$DRAIN_JS" clear >/dev/null 2>&1 || true; fi; }
if [ -f "$DRAIN_JS" ] && [ "${GATETEST_DRAIN_ON_DEPLOY:-1}" != "0" ]; then
  step drain
  trap drain_clear EXIT
  if command -v timeout >/dev/null 2>&1; then
    timeout 330 node "$DRAIN_JS" wait || echo "[deploy] drain: NOT CHECKED - the wait step failed or timed out; restarting now" >&2
  else
    node "$DRAIN_JS" wait || echo "[deploy] drain: NOT CHECKED - the wait step failed; restarting now" >&2
  fi
fi

# Restart the service.
step restart
if [ -n "${GATETEST_RESTART_CMD:-}" ]; then
  echo "[deploy] restarting via GATETEST_RESTART_CMD"
  bash -c "$GATETEST_RESTART_CMD"
elif command -v pm2 >/dev/null 2>&1 && pm2 describe gatetest >/dev/null 2>&1; then
  echo "[deploy] restarting pm2 process 'gatetest'"
  pm2 restart gatetest --update-env
else
  # The unit on the production box is `gatetest-web.service`, not
  # `gatetest.service`. This block matched only the exact name `gatetest.service`
  # until 2026-08-05, so on the box that actually serves gatetest.io it fell
  # through to the warning below: the deploy would fetch, build, print
  # "done", exit 0 — and leave the OLD process serving. A deploy that reports
  # success without restarting is the same class of bug as the CI workflow that
  # reported success without deploying (5b8e5be3).
  # Read the unit list ONCE into a variable and glob-match it. Do NOT pipe into
  # `grep -q` here: this script runs under `set -o pipefail`, and `grep -q`
  # exits the instant it matches, which closes the pipe and kills `systemctl`
  # with SIGPIPE (141). pipefail then reports 141 for the whole pipeline, so the
  # `if` is FALSE precisely when the unit DOES exist. That is why the original
  # `grep -q '^gatetest\.service'` never fired either — the bug was never really
  # the unit name, it was the pipeline. Verified on the box 2026-08-05:
  # the same grep prints MATCH interactively and fails inside this script.
  #
  # `|| true` used to hide BOTH cases here: systemd absent, and systemd present
  # but list-unit-files failing. Those are not the same event. The first is a
  # non-systemd box, which the warning below already covers; the second means we
  # cannot tell whether the unit exists, and a deploy that cannot find out
  # whether it restarted anything must not report success. This is the same
  # class of swallow that let /opt/gatetest sit 60 commits stale for six days.
  UNIT_FILES=""
  if command -v systemctl >/dev/null 2>&1; then
    if ! UNIT_FILES="$(systemctl list-unit-files --no-legend)"; then
      echo "[deploy] ERROR: 'systemctl list-unit-files' failed — cannot determine the restart unit." >&2
      echo "[deploy]        The new build is in place but the OLD process may still be serving." >&2
      exit 13
    fi
  fi
  RESTART_UNIT=""
  for unit in gatetest-web gatetest; do
    case "$UNIT_FILES" in
      *"${unit}.service"*) RESTART_UNIT="$unit"; break ;;
    esac
  done
  if [ -n "$RESTART_UNIT" ]; then
    echo "[deploy] restarting systemd unit '$RESTART_UNIT'"
    systemctl restart "$RESTART_UNIT"
  else
    echo "[deploy] WARNING: no restart mechanism found (set GATETEST_RESTART_CMD) — build is in place but the old process is still serving." >&2
  fi
fi

drain_clear

# Post-deploy smoke: the endpoints that burned us when the box served a stale build.
step health
sleep 3
SMOKE_FAILED=0
for probe in "https://${PUBLIC_HOST}/" "https://${PUBLIC_HOST}/pricing" "https://${PUBLIC_HOST}/api/status" "https://${PUBLIC_HOST}/icon.png"; do
  code=$(curl -s -o /dev/null -w "%{http_code}" --max-time 15 "$probe" || echo 000)
  echo "[deploy] smoke $probe -> $code"
  [ "$code" = "200" ] || SMOKE_FAILED=1
done
if [ "$SMOKE_FAILED" = "1" ]; then
  # #723: the health endpoints passed while / served a bare 500; a deploy whose
  # front door does not answer 200 is a failed deploy and must say so.
  echo "[deploy] ERROR: post-deploy smoke failed — a probed route did not return 200 (see the lines above)" >&2
  exit 3
fi
# 200s prove a process answers, not WHICH build it is. A restart that did not
# happen (the "no restart mechanism found" warning above) or a process that
# came back on the old build answers 200 too. The deploy is done only when
# the public site reports the commit just built — the same check blue/green
# makes before its cutover, here for every restart path.
HEALTH_TIMEOUT_S="${GATETEST_HEALTH_TIMEOUT_S:-120}"
HEALTH_INTERVAL_S="${GATETEST_HEALTH_INTERVAL_S:-5}"
HEALTH_DEADLINE=$((SECONDS + HEALTH_TIMEOUT_S))
SERVED=""
while :; do
  SERVED="$(served_commit)"
  [ "$SERVED" = "$AFTER" ] && break
  if [ "$SECONDS" -ge "$HEALTH_DEADLINE" ]; then
    OVERRIDE="$(runtime_commit_override)"
    if [ -n "$OVERRIDE" ]; then
      echo "[deploy] ERROR: $HEALTH_URL reports commit '${SERVED:-none}', not $AFTER — GIT_COMMIT is set in the web unit's environment ($OVERRIDE) and overrides the commit the build stamped; remove that line" >&2
    else
      echo "[deploy] ERROR: $HEALTH_URL reports commit '${SERVED:-none}', not $AFTER, ${HEALTH_TIMEOUT_S}s after the restart — the new build is on disk but the old process is serving" >&2
    fi
    exit 16
  fi
  sleep "$HEALTH_INTERVAL_S"
done
echo "[deploy] health: $HEALTH_URL reports $AFTER"

# The self-scan publish (Craig: built means on). The commit the box now serves scans
# itself (quick suite, the merge gate's own self-scan lane) and the result is POSTed,
# HMAC-signed, to /api/internal/self-scan-status, which feeds the site's "we scan
# ourselves" figure. It runs HERE, not in CI: the box has the tree and the token
# (ADR-007: no CI secret, no shared-runner minutes). NEVER FATAL: every outcome below
# ends in exit 0, so a missing token, a crashed scan or a refused POST cannot fail a
# deploy that already passed its health check; each prints one line to this log.
# Measured 2026-11-22 on a 2024 Mac: 52 s wall, 585 MB peak; here it runs under nice,
# a 1 GB / low-weight transient scope when systemd-run is usable, and a 300 s timeout.
step self-scan
self_scan_publish() {
  local token dir rc
  token="$(env_value website/.env.local GATETEST_INTERNAL_TOKEN)"
  [ -n "$token" ] || token="$(env_value "${GATETEST_UNIT_ENV_FILE:-/var/lib/gatetest/unit-env/platform.env}" GATETEST_INTERNAL_TOKEN)"
  [ -n "$token" ] || token="${GATETEST_INTERNAL_TOKEN:-}"
  if [ -z "$token" ]; then
    echo "[deploy] self-scan: NOT CHECKED - GATETEST_INTERNAL_TOKEN is in neither website/.env.local, the platform.env vault file nor the environment; nothing was published"
    return 0
  fi
  dir="$(mktemp -d)" || { echo "[deploy] self-scan: NOT CHECKED - no temp directory; nothing was published"; return 0; }
  local runner=(nice -n 15 timeout 300)
  if command -v systemd-run >/dev/null 2>&1 && systemd-run --scope --quiet true >/dev/null 2>&1; then
    runner=(systemd-run --scope --quiet -p MemoryMax=1G -p CPUWeight=20 nice -n 15 timeout 300)
  fi
  rc=0
  GATETEST_NO_TELEMETRY=1 GATETEST_REPORT_DIR="$dir" "${runner[@]}" node bin/gatetest.js --suite quick --parallel >"$dir/scan.log" 2>&1 || rc=$?
  # A blocked gate exits non-zero and is still published (BLOCKED is the honest answer);
  # a crash or a timeout leaves no report and the publisher says NOT CHECKED.
  echo "[deploy] self-scan: scan exited $rc"
  SELF_SCAN_COMMIT_SHA="$AFTER" GATETEST_INTERNAL_TOKEN="$token" \
    SELF_SCAN_STATUS_URL="${SELF_SCAN_STATUS_URL:-https://${PUBLIC_HOST}}" \
    node scripts/publish-self-scan.js --report-dir "$dir" 2>&1 || echo "[deploy] self-scan: publish FAILED (not fatal; the next deploy tries again)"
  rm -rf "$dir"
  return 0
}
self_scan_publish || echo "[deploy] self-scan: NOT CHECKED - the step itself failed (not fatal)"
echo "[deploy] done — verify /api/status shows ready:true"
