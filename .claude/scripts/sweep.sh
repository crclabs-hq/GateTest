#!/usr/bin/env bash
# GateTest never-idle sweep. Runs on Stop.
# Exit 0 = all green, stop is allowed.
# Exit 2 = something is red, wake the model with findings.
# Loop-guard: bounded to 3 consecutive rewakes per session so the model can't be
# trapped in an unfixable red state.
set -u

REPO="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$REPO" || exit 0

# Scratch files (the rewake count and step logs); tests point it at a throwaway directory.
SWEEP_TMP_DIR="${SWEEP_TMP_DIR:-/tmp}"
SENTINEL="${SWEEP_TMP_DIR}/gatetest-sweep-count-${USER:-nobody}.txt"
MAX_REWAKES=3

count=0
[ -f "$SENTINEL" ] && count=$(cat "$SENTINEL" 2>/dev/null || echo 0)
if ! [[ "$count" =~ ^[0-9]+$ ]]; then count=0; fi

if [ "$count" -ge "$MAX_REWAKES" ]; then
  rm -f "$SENTINEL"
  exit 0
fi

# Docs hygiene (Craig 2026-10-21: "we can never rely on docs if you dont update
# them every session"; GT-P.2 / D-7, 2026-10-26: a hard gate plus this hook).
# scripts/ops/session-end-docs.js checks the owner docs are dated today (the
# old owner-docs-fresh.js check, imported), that every living doc moved with
# the code it covers (docs/LIVING-DOCS.json), and that a plan status change
# moved the handoff ledger and the pin. Exit 0 clean, 1 drift, 2 not checked;
# anything non-zero is a finding. Checked BEFORE the clean-tree skip below: a
# session that only read and measured is exactly the one that used to leave
# the ledger and the owner queue describing a box that no longer exists.
docs_finding=""
docs_out=$(node scripts/ops/session-end-docs.js 2>&1)
docs_rc=$?
if [ "$docs_rc" -ne 0 ]; then
  docs_finding=$'\n- Docs drifted or could not be checked (exit '"$docs_rc"$'; the date in an owner doc means "checked", not "edited"):\n'"$(echo "$docs_out" | sed 's/^/    /')"$'\n  Re-measure what this session can (gatetest.io/api/platform-status, npm view,\n  git), record anything Craig told you, set LEDGER.json asOf and\n  blocking-on-craig.json updated to today, update each doc named above (or add a\n  "Docs-Reviewed: <doc> - <reason>" commit trailer), and move the ledger and pin\n  when a plan item changed status. Ship it as a PR.'
fi

# Usage Doctrine (2026-09-16): a session that changed nothing has nothing to
# sweep. Skip the suite, the build and the rewake when the tree is clean and
# HEAD is already a remote's main — every rewake is a full model turn. Any
# remote counts: since 2026-10-12 the code of record is Gluecron main and a
# clone's origin may be the frozen GitHub mirror, so "equals origin/main"
# alone ran the full suite on every stop of a clean Gluecron checkout.
# When only the owner docs are stale, report that alone: no code changed, so
# the suite and the build have nothing new to judge.
clean_tree=0
if git rev-parse --git-dir >/dev/null 2>&1; then
  if [ -z "$(git status --porcelain 2>/dev/null)" ] \
     && git for-each-ref --format='%(objectname)' 'refs/remotes/*/main' \
          | grep -qx "$(git rev-parse HEAD)"; then
    clean_tree=1
  fi
fi
if [ "$clean_tree" -eq 1 ] && [ -z "$docs_finding" ]; then
  rm -f "$SENTINEL"
  exit 0
fi
findings="$docs_finding"

if [ "$clean_tree" -eq 0 ]; then
# 1. Tests — through the project runner (Bible sweep checklist, 2026-09-05):
# the bare `node --test` form hangs for hours on a leaked handle, and the
# `--test-force-exit` form exits before every file has reported.
# A suite that stopped before its SUITE line (killed by the hook's time limit, a signal,
# a crash of the runner) judged nothing: it is NOT CHECKED, never "failing" with an empty
# list and never a pass (measured 2026-11-20: a sweep killed at 785/1315 files printed
# "Tests failing:" and no file).
tests_log="${SWEEP_TMP_DIR}/gatetest-sweep-tests.log"
tests_args=(--timeout 60000 --deadline-ms "${SWEEP_DEADLINE_MS:-780000}")
if [ -n "${SWEEP_SHARD:-}" ]; then
  tests_args+=(--shard "$SWEEP_SHARD")
fi
if [ -n "${SWEEP_TIMINGS_FILE:-}" ] && [ -f "$SWEEP_TIMINGS_FILE" ]; then
  tests_args+=(--timings-in "$SWEEP_TIMINGS_FILE")
fi
node scripts/run-tests.js "${tests_args[@]}" tests/*.test.js >"$tests_log" 2>&1
tests_rc=$?
if [ "$tests_rc" -ne 0 ]; then
  if grep -aq '^SUITE: ' "$tests_log"; then
    failed=$(grep -aE "^(✗ |not ok|# fail|SUITE: FAILED)" "$tests_log" | head -5 | sed 's/^/    /')
    findings+=$'\n- Tests failing:\n'"$failed"
  elif grep -aq '^SWEEP PARTIAL_NOT_CHECKED:' "$tests_log"; then
    partial=$(grep -aE "^(SWEEP PARTIAL_NOT_CHECKED:|Reason:|Timed out|Not run|Unstarted)" "$tests_log" | head -6 | sed 's/^/    /')
    findings+=$'\n- Tests NOT CHECKED: the suite stopped before finishing all files (exit '"$tests_rc"$'; '"$tests_log"$'):\n'"$partial"
  elif grep -aq '^SWEEP FAILED:' "$tests_log"; then
    failed=$(grep -aE "^(SWEEP FAILED:|Reason:|Failed|✗ )" "$tests_log" | head -6 | sed 's/^/    /')
    findings+=$'\n- Tests failing:\n'"$failed"
  else
    last=$(grep -a 'heartbeat' "$tests_log" | tail -1 | sed 's/^# runner: heartbeat /    last progress: /')
    findings+=$'\n- Tests NOT CHECKED: the suite stopped before it reported (exit '"$tests_rc"$'; no SUITE line in '"$tests_log"$')\n'"$last"
  fi
fi

# 2. Website build — one build at a time across overlapping sweeps, with a
# lock that works without flock (macOS). Details in sweep-build.sh. Only exit 0
# is a pass: a build already running elsewhere is reported as not checked, and
# any other code, a crash or a signal included, as failing (sweep-verdict.sh).
if [ -d website/node_modules ]; then
  # shellcheck source=sweep-verdict.sh
  . "$REPO/.claude/scripts/sweep-verdict.sh"
  findings+="$(sweep_build_step "$REPO" "${SWEEP_TMP_DIR}/gatetest-sweep-build.log")"
fi

# 3. Module registry loads
if ! node bin/gatetest.js --list >"${SWEEP_TMP_DIR}/gatetest-sweep-modules.log" 2>&1; then
  err=$(head -3 "${SWEEP_TMP_DIR}/gatetest-sweep-modules.log" | sed 's/^/    /')
  findings+=$'\n- Module registry failing to load:\n'"$err"
fi

# 4. Unresolved TODO/FIXME in recently-touched files (git diff HEAD)
if git rev-parse --git-dir >/dev/null 2>&1; then
  recent=$(git diff --name-only HEAD 2>/dev/null | grep -E '\.(js|ts|tsx)$' || true)
  if [ -n "$recent" ]; then
    todos=$(echo "$recent" | xargs -r grep -l -E 'TODO|FIXME' 2>/dev/null | head -5 | sed 's/^/    /')
    if [ -n "$todos" ]; then
      findings+=$'\n- TODO/FIXME in touched files:\n'"$todos"
    fi
  fi
fi

# 5. Agent MCP tool diet check (GT-F.139)
if [ -f "$REPO/scripts/ops/agent-mcp-diet-check.js" ] && [ -d "$REPO/.claude/agents" ]; then
  diet_out=$(node scripts/ops/agent-mcp-diet-check.js 2>&1)
  diet_rc=$?
  if [ "$diet_rc" -ne 0 ]; then
    findings+=$'\n- Agent MCP tool diet violation or not checked (exit '"$diet_rc"$'):\n'"$(echo "$diet_out" | head -10 | sed 's/^/    /')"
  fi
fi
fi # clean_tree -eq 0

if [ -z "$findings" ]; then
  rm -f "$SENTINEL"
  exit 0
fi

count=$((count + 1))
echo "$count" > "$SENTINEL"

cat >&2 <<EOF
Never-idle sweep found issues ($count/$MAX_REWAKES):
$findings

Per CLAUDE.md ALWAYS-ON MODE: fix these before ending the turn. If any item
falls under THE BOSS RULE (pricing / DNS / Stripe / deploys / new deps / brand
copy / external APIs / major arch / money-user-comms), escalate to Craig instead
of auto-fixing.
EOF
exit 2
