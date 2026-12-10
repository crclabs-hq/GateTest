#!/usr/bin/env bash
# install-workspaces.sh — POSIX-compatible bash workspace installer.
#
# Walks the repo, finds every package.json (excluding node_modules/.next/build),
# and runs `npm ci` if package-lock.json is present, falling back to
# `npm install` if no lockfile exists. Idempotent — safe to run multiple times.
#
# Network resilience: wraps every install in a 3-attempt retry with exponential
# backoff (5s, 15s, 30s) against transient ECONNRESET / 503 / DNS blips.
#
# Tight-disk resilience: when free space drops below INSTALL_WORKSPACES_TIGHT_DISK_MB,
# auto-switches to sequential installs (max_jobs=1) and reclaims any verified
# workspace-local .gatetest/ NPM_CONFIG_CACHE before install and after each workspace.
#
# Usage:
#   bash scripts/install-workspaces.sh [repo_root]
#
# Environment:
#   INSTALL_WORKSPACES_JOBS          — max parallel workspace installs (default: 4)
#   INSTALL_WORKSPACES_MAX_ATTEMPTS  — retry attempts per workspace (default: 3)
#   INSTALL_WORKSPACES_TIGHT_DISK_MB — tight-disk auto-detect threshold in MiB (default: 1536; 0 disables)
#   INSTALL_WORKSPACES_CLEAN_CACHE   — 1 to purge workspace-local .gatetest/ NPM_CONFIG_CACHE after each workspace (default: 0)
#   INSTALL_WORKSPACES_PRUNE_DIRS    — colon- or comma-separated relative paths installed first and pruned right after install
#
# Exit codes: 0=all succeeded, 1=install failed, 2=invalid configuration
set -euo pipefail

die_cfg() { echo "install-workspaces: $1" >&2; exit 2; }

ROOT_DIR="${1:-$(pwd)}"
MAX_JOBS="${INSTALL_WORKSPACES_JOBS:-4}"
MAX_ATTEMPTS="${INSTALL_WORKSPACES_MAX_ATTEMPTS:-3}"
TIGHT_DISK_MB="${INSTALL_WORKSPACES_TIGHT_DISK_MB:-1536}"
CLEAN_CACHE_AFTER_EACH="${INSTALL_WORKSPACES_CLEAN_CACHE:-0}"
PRUNE_DIRS_RAW="${INSTALL_WORKSPACES_PRUNE_DIRS:-}"
BACKOFF_SECONDS=(0 5 15 30)  # index = attempt number; 0 is unused

[[ "$MAX_JOBS" =~ ^[1-9][0-9]*$ ]] || die_cfg "invalid INSTALL_WORKSPACES_JOBS='$MAX_JOBS' (expected positive integer)"
[[ "$MAX_ATTEMPTS" =~ ^[1-9][0-9]*$ ]] || die_cfg "invalid INSTALL_WORKSPACES_MAX_ATTEMPTS='$MAX_ATTEMPTS' (expected positive integer)"
[[ "$TIGHT_DISK_MB" =~ ^(0|[1-9][0-9]*)$ ]] || die_cfg "invalid INSTALL_WORKSPACES_TIGHT_DISK_MB='$TIGHT_DISK_MB' (expected non-negative integer)"
if [ "$CLEAN_CACHE_AFTER_EACH" != "0" ] && [ "$CLEAN_CACHE_AFTER_EACH" != "1" ]; then
  die_cfg "invalid INSTALL_WORKSPACES_CLEAN_CACHE='$CLEAN_CACHE_AFTER_EACH' (expected 0 or 1)"
fi

PRUNE_LIST=()
if [ -n "$PRUNE_DIRS_RAW" ]; then
  PRUNE_NORM="${PRUNE_DIRS_RAW//,/:}"
  case ":$PRUNE_NORM:" in *"::"*) die_cfg "invalid INSTALL_WORKSPACES_PRUNE_DIRS='$PRUNE_DIRS_RAW' (empty entry)" ;; esac
  PRUNE_REST="$PRUNE_NORM:"
  while [ -n "$PRUNE_REST" ]; do
    PRUNE_ITEM="${PRUNE_REST%%:*}"
    PRUNE_REST="${PRUNE_REST#*:}"
    case "$PRUNE_ITEM" in /*|~*|*\\*|*$'\n'*|*$'\r'*|*$'\t'*)
      die_cfg "invalid INSTALL_WORKSPACES_PRUNE_DIRS entry '$PRUNE_ITEM' (must be safe relative path)" ;;
    esac
    PRUNE_ITEM="${PRUNE_ITEM%/}"
    if [ -z "$PRUNE_ITEM" ] || [[ "$PRUNE_ITEM" =~ ^[[:space:]]*$ ]]; then
      die_cfg "invalid INSTALL_WORKSPACES_PRUNE_DIRS entry '$PRUNE_ITEM' (empty path)"
    fi
    case "/$PRUNE_ITEM/" in */../*|*/./*|*//*)
      die_cfg "invalid INSTALL_WORKSPACES_PRUNE_DIRS entry '$PRUNE_ITEM' (path traversal disallowed)" ;;
    esac
    PRUNE_LIST[${#PRUNE_LIST[@]}]="$PRUNE_ITEM"
  done
fi

if [ ! -d "$ROOT_DIR" ]; then
  echo "install-workspaces: root directory '$ROOT_DIR' does not exist" >&2
  exit 1
fi
while [ "$ROOT_DIR" != "/" ] && [ "${ROOT_DIR%/}" != "$ROOT_DIR" ]; do ROOT_DIR="${ROOT_DIR%/}"; done
ROOT_REAL="$(cd "$ROOT_DIR" && pwd -P)"

# Print available disk space in MiB for the filesystem holding $1 (POSIX df -Pm).
free_disk_mb() {
  local avail=""
  if avail="$(df -Pm "$1" | awk 'NR==2 {print $4}')" && [[ "$avail" =~ ^[0-9]+$ ]]; then
    printf '%s\n' "$avail"
    return 0
  fi
  return 1
}

# Verify NPM_CONFIG_CACHE is a real directory strictly inside "$ROOT_REAL/.gatetest/"
# without following symlinks that escape .gatetest/. Prints canonical path on success.
resolve_safe_workspace_cache() {
  local raw="${NPM_CONFIG_CACHE:-}" clean gatetest_real cache_real
  [ -n "$raw" ] || return 1
  clean="$raw"
  while [ "$clean" != "/" ] && [ "${clean%/}" != "$clean" ]; do clean="${clean%/}"; done
  [ ! -L "$clean" ] && [ -d "$clean" ] && [ -d "$ROOT_REAL/.gatetest" ] && [ ! -L "$ROOT_REAL/.gatetest" ] || return 1
  gatetest_real="$(cd "$ROOT_REAL/.gatetest" && pwd -P)" || return 1
  cache_real="$(cd "$clean" && pwd -P)" || return 1
  [ "$gatetest_real" = "$ROOT_REAL/.gatetest" ] || return 1
  case "$cache_real" in
    "$gatetest_real/"?*) printf '%s\n' "$cache_real"; return 0 ;;
    *) return 1 ;;
  esac
}

# Reclaim verified workspace-local NPM_CONFIG_CACHE and log free MB delta.
reclaim_workspace_cache() {
  local phase="$1" label="${2:-clean-cache}" cache_real="" before_mb="unknown" after_mb="unknown" probed=""
  if cache_real="$(resolve_safe_workspace_cache)"; then
    if probed="$(free_disk_mb "$ROOT_DIR")"; then before_mb="$probed"; fi
    rm -rf "$cache_real"
    if probed="$(free_disk_mb "$ROOT_DIR")"; then after_mb="$probed"; fi
    echo "install-workspaces: $label mode: reclaimed '$cache_real' ($phase; free disk: ${before_mb}MB -> ${after_mb}MB)"
    return 0
  fi
  if [ "$phase" = "pre-install" ]; then
    if [ -n "${NPM_CONFIG_CACHE:-}" ] && { [ -e "$NPM_CONFIG_CACHE" ] || [ -L "$NPM_CONFIG_CACHE" ]; }; then
      echo "install-workspaces: $label mode: leaving NPM_CONFIG_CACHE='$NPM_CONFIG_CACHE' untouched (outside '$ROOT_REAL/.gatetest/')"
    else
      if probed="$(free_disk_mb "$ROOT_DIR")"; then before_mb="$probed"; fi
      echo "install-workspaces: $label mode: no workspace-local npm cache to reclaim before install (free disk: ${before_mb}MB)"
    fi
  fi
  return 0
}

is_prune_dir() {
  [ "${#PRUNE_LIST[@]}" -gt 0 ] || return 1
  local i=0
  while [ "$i" -lt "${#PRUNE_LIST[@]}" ]; do
    [ "${PRUNE_LIST[$i]}" = "$1" ] && return 0
    i=$((i + 1))
  done
  return 1
}

CACHE_MODE_LABEL="clean-cache"
if [ "$TIGHT_DISK_MB" -gt 0 ]; then
  AVAIL_MB=""
  if AVAIL_MB="$(free_disk_mb "$ROOT_DIR")"; then
    if [ "$AVAIL_MB" -lt "$TIGHT_DISK_MB" ]; then
      ORIG_MAX_JOBS="$MAX_JOBS"
      MAX_JOBS=1
      CLEAN_CACHE_AFTER_EACH=1
      CACHE_MODE_LABEL="tight-disk"
      echo "install-workspaces: tight-disk mode enabled (free=${AVAIL_MB}MB < threshold=${TIGHT_DISK_MB}MB): forcing max_jobs=1 (was $ORIG_MAX_JOBS) and cleaning workspace-local npm cache"
      reclaim_workspace_cache "pre-install" "tight-disk"
    fi
  else
    echo "install-workspaces: warning: unable to determine free disk space for '$ROOT_DIR'; skipping tight-disk auto-detection" >&2
  fi
fi

if [ "$CLEAN_CACHE_AFTER_EACH" = "1" ] && [ "$CACHE_MODE_LABEL" != "tight-disk" ]; then
  if [ "$MAX_JOBS" -gt 1 ]; then
    echo "install-workspaces: clean-cache mode: forcing max_jobs=1 (was $MAX_JOBS) to safely reclaim workspace-local npm cache after each workspace"
    MAX_JOBS=1
  fi
  if [ -n "${NPM_CONFIG_CACHE:-}" ] && { [ -e "$NPM_CONFIG_CACHE" ] || [ -L "$NPM_CONFIG_CACHE" ]; }; then
    if ! resolve_safe_workspace_cache >/dev/null; then
      echo "install-workspaces: clean-cache mode: leaving NPM_CONFIG_CACHE='$NPM_CONFIG_CACHE' untouched (outside '$ROOT_REAL/.gatetest/')"
    fi
  fi
fi

# Run `npm ci` (or `npm install`) with retry; cleans partial node_modules between attempts.
npm_with_retry() {
  local dir="$1" mode="$2" attempt=1 cmd
  if [ "$mode" = "ci" ]; then
    cmd="npm ci"
  else
    cmd="npm install --no-audit --no-fund --no-package-lock"
  fi
  while [ "$attempt" -le "$MAX_ATTEMPTS" ]; do
    if [ "$attempt" -gt 1 ]; then
      local wait_s=30
      if [ "$attempt" -lt "${#BACKOFF_SECONDS[@]}" ]; then wait_s="${BACKOFF_SECONDS[$attempt]}"; fi
      echo "install-workspaces: attempt $attempt/$MAX_ATTEMPTS for '$dir' after ${wait_s}s backoff"
      sleep "$wait_s"
      # Clean half-written tree before retrying. ECONNRESET mid-extract
      # leaves dangling symlinks that confuse the next npm ci.
      rm -rf "$dir/node_modules" 2>/dev/null || true # gatetest:swallow-ok reason="cleanup before retry — failure to delete a partial tree is non-fatal, npm ci will report the real error"
      if [ "$CLEAN_CACHE_AFTER_EACH" = "1" ]; then
        reclaim_workspace_cache "before retry: $dir" "$CACHE_MODE_LABEL"
      fi
    fi
    if ( cd "$dir" && $cmd ); then return 0; fi
    echo "install-workspaces: $cmd failed in '$dir' (attempt $attempt/$MAX_ATTEMPTS)" >&2
    attempt=$((attempt + 1))
  done
  return 1
}

echo "install-workspaces: scanning '$ROOT_DIR' for package.json files (max_jobs=$MAX_JOBS)..."

# Temp dir holds per-workspace logs and FIFO semaphore (Bash 3.2 + Bash 5+ safe).
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT
TMP_LIST="$WORK_DIR/raw-pkgs.txt"
SORTED_LIST="$WORK_DIR/sorted-pkgs.txt"

find "$ROOT_DIR" \
  -type d \( -name node_modules -o -name .next -o -name build -o -name .git -o -name .worktrees -o -name scratchpad -o -name reliability-corpus \) -prune \
  -o -type f -name package.json -print \
  | sort > "$TMP_LIST"

# Schedule pruned workspaces first, then LPT by package-lock.json byte size.
: > "$WORK_DIR/weighted-pkgs.txt"
while IFS= read -r PKG_JSON; do
  PKG_DIR="$(dirname "$PKG_JSON")"
  # Skip nested checkouts and static fixtures (scan inputs, not runtime workspaces).
  case "$PKG_DIR" in
    *"/.claude/"*|*"/arena-scaffold"|*"/benchmarks/bench-target"|*"/tests/fixtures/"*) continue ;;
  esac
  if [ "$PKG_DIR" = "$ROOT_DIR" ]; then REL_DIR="."; else REL_DIR="${PKG_DIR#"$ROOT_DIR/"}"; fi
  PRUNE_FLAG=0
  if is_prune_dir "$REL_DIR"; then PRUNE_FLAG=1; fi
  WEIGHT=0
  if [ -f "$PKG_DIR/package-lock.json" ]; then
    WEIGHT="$(wc -c < "$PKG_DIR/package-lock.json" | tr -d '[:space:]')"
  fi
  printf '%s\t%s\t%s\n' "$PRUNE_FLAG" "$WEIGHT" "$PKG_DIR" >> "$WORK_DIR/weighted-pkgs.txt"
done < "$TMP_LIST"

LC_ALL=C sort -t $'\t' -k1,1nr -k2,2nr -k3,3 "$WORK_DIR/weighted-pkgs.txt" > "$SORTED_LIST"

DIRS=()
MODES=()
COUNT=0
PRUNE_COUNT=0
while IFS=$'\t' read -r PRUNE_FLAG _WEIGHT PKG_DIR; do
  [ -n "$PKG_DIR" ] || continue
  DIRS[$COUNT]="$PKG_DIR"
  if [ -f "$PKG_DIR/package-lock.json" ]; then MODES[$COUNT]="ci"; else MODES[$COUNT]="install"; fi
  if [ "$PRUNE_FLAG" = "1" ]; then PRUNE_COUNT=$((PRUNE_COUNT + 1)); fi
  COUNT=$((COUNT + 1))
done < "$SORTED_LIST"

if [ "$COUNT" -eq 0 ]; then
  echo "install-workspaces: done. installed=0 failed=0"
  exit 0
fi

INSTALLED=0
FAILED=0

run_workspace_range() {
  local start_idx="$1" end_idx="$2" prune_after="$3"
  local batch_count=$((end_idx - start_idx)) sem_slots="$MAX_JOBS"
  if [ "$batch_count" -lt "$sem_slots" ]; then sem_slots="$batch_count"; fi

  local sem_fifo="$WORK_DIR/sem-${start_idx}.fifo"
  mkfifo "$sem_fifo"
  exec 3<>"$sem_fifo"
  rm -f "$sem_fifo"
  local slot_idx=0
  while [ "$slot_idx" -lt "$sem_slots" ]; do
    printf '\n' >&3
    slot_idx=$((slot_idx + 1))
  done

  local pids=() idx="$start_idx"
  while [ "$idx" -lt "$end_idx" ]; do
    local pkg_dir="${DIRS[$idx]}" mode="${MODES[$idx]}" log_file="$WORK_DIR/ws-$idx.log"
    IFS= read -r _ <&3
    if [ "$mode" = "ci" ]; then
      echo "install-workspaces: starting npm ci in '$pkg_dir'"
    else
      echo "install-workspaces: starting npm install in '$pkg_dir' (no lockfile)"
    fi
    (
      trap 'printf "\n" >&3' EXIT
      ws_rc=0
      if npm_with_retry "$pkg_dir" "$mode" 3>&- >"$log_file" 2>&1; then ws_rc=0; else ws_rc=$?; fi
      if [ "$ws_rc" -eq 0 ] && [ "$prune_after" = "1" ]; then
        if [ -d "$pkg_dir/node_modules" ] && [ ! -L "$pkg_dir/node_modules" ]; then
          rm -rf "$pkg_dir/node_modules"
          echo "install-workspaces: pruned '$pkg_dir/node_modules' after verified install" >> "$log_file"
        fi
      fi
      if [ "$CLEAN_CACHE_AFTER_EACH" = "1" ]; then
        reclaim_workspace_cache "post-install: $pkg_dir" "$CACHE_MODE_LABEL" 3>&- >>"$log_file" 2>&1
      fi
      exit "$ws_rc"
    ) &
    pids[$idx]=$!
    idx=$((idx + 1))
  done

  idx="$start_idx"
  while [ "$idx" -lt "$end_idx" ]; do
    local pid="${pids[$idx]}" pkg_dir="${DIRS[$idx]}" mode="${MODES[$idx]}" log_file="$WORK_DIR/ws-$idx.log" rc=0
    if wait "$pid"; then rc=0; else rc=$?; fi
    if [ "$rc" -eq 0 ]; then
      INSTALLED=$((INSTALLED + 1))
      echo "install-workspaces: OK npm $mode in '$pkg_dir'"
      if [ -s "$log_file" ]; then cat "$log_file"; fi
    else
      FAILED=$((FAILED + 1))
      echo "install-workspaces: FAILED npm $mode in '$pkg_dir' after $MAX_ATTEMPTS attempts (exit $rc)" >&2
      if [ -s "$log_file" ]; then cat "$log_file" >&2; fi
    fi
    idx=$((idx + 1))
  done
  exec 3>&-
}

if [ "$PRUNE_COUNT" -gt 0 ]; then run_workspace_range 0 "$PRUNE_COUNT" 1; fi
if [ "$PRUNE_COUNT" -lt "$COUNT" ]; then run_workspace_range "$PRUNE_COUNT" "$COUNT" 0; fi

echo "install-workspaces: done. installed=$INSTALLED failed=$FAILED"
if [ "$FAILED" -gt 0 ]; then exit 1; fi
