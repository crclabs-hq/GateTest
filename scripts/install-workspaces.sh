#!/usr/bin/env bash
# install-workspaces.sh — POSIX-compatible bash workspace installer.
#
# Walks the repo, finds every package.json (excluding node_modules/.next/build),
# and runs `npm ci` if package-lock.json is present, falling back to
# `npm install` if no lockfile exists. Idempotent — safe to run multiple times.
#
# This kills the brittle "remember to cd website && npm ci" pattern.
# Every CI job should call this single script.
#
# Network resilience: GitHub Actions runners regularly hit transient
# ECONNRESET / 503 / DNS hiccups against the npm registry mid-install. A
# single transient blip should not fail CI — every install is wrapped in
# a 3-attempt retry with exponential backoff (5s, 15s, 30s).
#
# Usage:
#   bash scripts/install-workspaces.sh [repo_root]
#
# Environment:
#   INSTALL_WORKSPACES_JOBS          — max parallel workspace installs (default: 4)
#   INSTALL_WORKSPACES_MAX_ATTEMPTS  — retry attempts per workspace (default: 3)
#
# Exit codes:
#   0 — all installs succeeded
#   1 — at least one install failed after all retries
#   2 — invalid configuration
set -euo pipefail

ROOT_DIR="${1:-$(pwd)}"
MAX_JOBS="${INSTALL_WORKSPACES_JOBS:-4}"
MAX_ATTEMPTS="${INSTALL_WORKSPACES_MAX_ATTEMPTS:-3}"
BACKOFF_SECONDS=(0 5 15 30)  # index = attempt number; 0 is unused

if ! [[ "$MAX_JOBS" =~ ^[1-9][0-9]*$ ]]; then
  echo "install-workspaces: invalid INSTALL_WORKSPACES_JOBS='$MAX_JOBS' (expected positive integer)" >&2
  exit 2
fi

if ! [[ "$MAX_ATTEMPTS" =~ ^[1-9][0-9]*$ ]]; then
  echo "install-workspaces: invalid INSTALL_WORKSPACES_MAX_ATTEMPTS='$MAX_ATTEMPTS' (expected positive integer)" >&2
  exit 2
fi

if [ ! -d "$ROOT_DIR" ]; then
  echo "install-workspaces: root directory '$ROOT_DIR' does not exist" >&2
  exit 1
fi

# Run `npm ci` (or `npm install`) with retry. Cleans node_modules between
# attempts so a half-written tree from a failed install doesn't poison
# the next try.
#
# $1 — directory to install in
# $2 — "ci" or "install"
npm_with_retry() {
  local dir="$1"
  local mode="$2"
  local attempt=1
  local cmd
  if [ "$mode" = "ci" ]; then
    cmd="npm ci"
  else
    cmd="npm install --no-audit --no-fund --no-package-lock"
  fi

  while [ "$attempt" -le "$MAX_ATTEMPTS" ]; do
    if [ "$attempt" -gt 1 ]; then
      local wait_s=30
      if [ "$attempt" -lt "${#BACKOFF_SECONDS[@]}" ]; then
        wait_s="${BACKOFF_SECONDS[$attempt]}"
      fi
      echo "install-workspaces: attempt $attempt/$MAX_ATTEMPTS for '$dir' after ${wait_s}s backoff"
      sleep "$wait_s"
      # Clean half-written tree before retrying. ECONNRESET mid-extract
      # leaves dangling symlinks that confuse the next npm ci.
      rm -rf "$dir/node_modules" 2>/dev/null || true # gatetest:swallow-ok reason="cleanup before retry — failure to delete a partial tree is non-fatal, npm ci will report the real error"
    fi
    if ( cd "$dir" && $cmd ); then
      return 0
    fi
    echo "install-workspaces: $cmd failed in '$dir' (attempt $attempt/$MAX_ATTEMPTS)" >&2
    attempt=$((attempt + 1))
  done
  return 1
}

echo "install-workspaces: scanning '$ROOT_DIR' for package.json files (max_jobs=$MAX_JOBS)..."

# Find every package.json, excluding node_modules, .next, build, .git output.
# Using a temp workspace dir keeps logs grouped per workspace without interleaving
# and holds the FIFO semaphore cleanly on both Bash 3.2 (macOS) and Bash 5+ (Linux).
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT
TMP_LIST="$WORK_DIR/raw-pkgs.txt"
SORTED_LIST="$WORK_DIR/sorted-pkgs.txt"

find "$ROOT_DIR" \
  -type d \( -name node_modules -o -name .next -o -name build -o -name .git -o -name .worktrees -o -name scratchpad -o -name reliability-corpus \) -prune \
  -o -type f -name package.json -print \
  | sort > "$TMP_LIST"

# Schedule longest-processing-time-first (LPT) by package-lock.json byte size so
# the largest workspace (e.g. website/) starts at t=0 while smaller workspaces
# complete in its shadow.
: > "$WORK_DIR/weighted-pkgs.txt"
while IFS= read -r PKG_JSON; do
  PKG_DIR="$(dirname "$PKG_JSON")"

  # Skip nested checkouts and static benchmark/scaffold fixtures that are
  # never executed as runtime workspaces in CI. A package.json under
  # tests/fixtures/ is scan input (a manifest the engine reads), not a
  # workspace: installing it ran npm ci on a deliberately mismatched lockfile.
  case "$PKG_DIR" in
    *"/.claude/"*|*"/arena-scaffold"|*"/benchmarks/bench-target"|*"/tests/fixtures/"*)
      continue
      ;;
  esac

  WEIGHT=0
  if [ -f "$PKG_DIR/package-lock.json" ]; then
    WEIGHT="$(wc -c < "$PKG_DIR/package-lock.json" | tr -d '[:space:]')"
  fi
  printf '%s\t%s\n' "$WEIGHT" "$PKG_DIR" >> "$WORK_DIR/weighted-pkgs.txt"
done < "$TMP_LIST"

LC_ALL=C sort -t $'\t' -k1,1nr -k2,2 "$WORK_DIR/weighted-pkgs.txt" > "$SORTED_LIST"

DIRS=()
MODES=()
COUNT=0
while IFS=$'\t' read -r _WEIGHT PKG_DIR; do
  [ -n "$PKG_DIR" ] || continue
  DIRS[$COUNT]="$PKG_DIR"
  if [ -f "$PKG_DIR/package-lock.json" ]; then
    MODES[$COUNT]="ci"
  else
    MODES[$COUNT]="install"
  fi
  COUNT=$((COUNT + 1))
done < "$SORTED_LIST"

if [ "$COUNT" -eq 0 ]; then
  echo "install-workspaces: done. installed=0 failed=0"
  exit 0
fi

SEM_SLOTS="$MAX_JOBS"
if [ "$COUNT" -lt "$SEM_SLOTS" ]; then
  SEM_SLOTS="$COUNT"
fi

SEM_FIFO="$WORK_DIR/sem.fifo"
mkfifo "$SEM_FIFO"
exec 3<>"$SEM_FIFO"
rm -f "$SEM_FIFO"

SLOT_IDX=0
while [ "$SLOT_IDX" -lt "$SEM_SLOTS" ]; do
  printf '\n' >&3
  SLOT_IDX=$((SLOT_IDX + 1))
done

PIDS=()
IDX=0
while [ "$IDX" -lt "$COUNT" ]; do
  PKG_DIR="${DIRS[$IDX]}"
  MODE="${MODES[$IDX]}"
  LOG_FILE="$WORK_DIR/ws-$IDX.log"

  IFS= read -r _ <&3
  if [ "$MODE" = "ci" ]; then
    echo "install-workspaces: starting npm ci in '$PKG_DIR'"
  else
    echo "install-workspaces: starting npm install in '$PKG_DIR' (no lockfile)"
  fi

  (
    trap 'printf "\n" >&3' EXIT
    npm_with_retry "$PKG_DIR" "$MODE" 3>&- >"$LOG_FILE" 2>&1
  ) &
  PIDS[$IDX]=$!
  IDX=$((IDX + 1))
done

INSTALLED=0
FAILED=0
IDX=0
while [ "$IDX" -lt "$COUNT" ]; do
  PID="${PIDS[$IDX]}"
  PKG_DIR="${DIRS[$IDX]}"
  MODE="${MODES[$IDX]}"
  LOG_FILE="$WORK_DIR/ws-$IDX.log"

  RC=0
  if wait "$PID"; then
    RC=0
  else
    RC=$?
  fi

  if [ "$RC" -eq 0 ]; then
    INSTALLED=$((INSTALLED + 1))
    echo "install-workspaces: OK npm $MODE in '$PKG_DIR'"
    if [ -s "$LOG_FILE" ]; then
      cat "$LOG_FILE"
    fi
  else
    FAILED=$((FAILED + 1))
    echo "install-workspaces: FAILED npm $MODE in '$PKG_DIR' after $MAX_ATTEMPTS attempts (exit $RC)" >&2
    if [ -s "$LOG_FILE" ]; then
      cat "$LOG_FILE" >&2
    fi
  fi
  IDX=$((IDX + 1))
done

exec 3>&-

echo "install-workspaces: done. installed=$INSTALLED failed=$FAILED"

if [ "$FAILED" -gt 0 ]; then
  exit 1
fi
