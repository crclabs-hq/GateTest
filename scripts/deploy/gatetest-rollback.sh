#!/usr/bin/env bash
# gatetest-rollback.sh — 5-second atomic rollback to the previous verified slot.
#
# Atomically swaps <root>/releases/current back to <root>/releases/previous,
# toggles <root>/state/active-port (3001 <-> 3002), runs optional health and
# cutover commands, and exits non-zero cleanly if no previous release exists.
#
# Usage:
#   gatetest-rollback.sh --root <dir> [--health-cmd <cmd>] [--cutover-cmd <cmd>]
set -euo pipefail

ROOT=""
HEALTH_CMD=""
CUTOVER_CMD=""
SLOT_A="3001"
SLOT_B="3002"

log() {
  printf '[rollback] %s\n' "$*"
}

fail() {
  printf '[rollback] ERROR: %s\n' "$*" >&2
  exit 1
}

usage() {
  printf 'Usage: gatetest-rollback.sh --root <dir> [--health-cmd <cmd>] [--cutover-cmd <cmd>]\n' >&2
  exit 2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --root)
      [[ $# -ge 2 ]] || usage
      ROOT="$2"
      shift 2
      ;;
    --root=*)
      ROOT="${1#--root=}"
      shift
      ;;
    --health-cmd)
      [[ $# -ge 2 ]] || usage
      HEALTH_CMD="$2"
      shift 2
      ;;
    --health-cmd=*)
      HEALTH_CMD="${1#--health-cmd=}"
      shift
      ;;
    --cutover-cmd)
      [[ $# -ge 2 ]] || usage
      CUTOVER_CMD="$2"
      shift 2
      ;;
    --cutover-cmd=*)
      CUTOVER_CMD="${1#--cutover-cmd=}"
      shift
      ;;
    --help|-h)
      usage
      ;;
    *)
      fail "Unknown argument: $1"
      ;;
  esac
done

[[ -n "$ROOT" ]] || fail "Missing required --root <dir>"

RELEASES_DIR="${ROOT}/releases"
STATE_DIR="${ROOT}/state"
CURRENT_LINK="${RELEASES_DIR}/current"
PREVIOUS_LINK="${RELEASES_DIR}/previous"
ACTIVE_PORT_FILE="${STATE_DIR}/active-port"

[[ -L "$PREVIOUS_LINK" ]] || fail "No previous release symlink found at $PREVIOUS_LINK"
TARGET_SHA="$(readlink "$PREVIOUS_LINK")"
[[ -n "$TARGET_SHA" ]] || fail "Previous release symlink is empty"

if [[ ! "$TARGET_SHA" =~ ^[A-Za-z0-9._-]+$ || "$TARGET_SHA" == "." || "$TARGET_SHA" == ".." ]]; then
  fail "Invalid previous release sha: $TARGET_SHA"
fi

TARGET_DIR="${RELEASES_DIR}/${TARGET_SHA}"
[[ -d "$TARGET_DIR" && ! -L "$TARGET_DIR" ]] || fail "Previous release directory missing: $TARGET_DIR"

OLD_CURRENT=""
if [[ -L "$CURRENT_LINK" ]]; then
  OLD_CURRENT="$(readlink "$CURRENT_LINK")"
fi

if [[ -n "$OLD_CURRENT" && "$OLD_CURRENT" == "$TARGET_SHA" ]]; then
  fail "Previous release '${TARGET_SHA}' is already active as current"
fi

[[ -f "$ACTIVE_PORT_FILE" ]] || fail "Missing active-port state file: $ACTIVE_PORT_FILE"
ACTIVE_PORT="$(tr -d '[:space:]' < "$ACTIVE_PORT_FILE")"
if [[ "$ACTIVE_PORT" == "$SLOT_A" ]]; then
  TARGET_PORT="$SLOT_B"
elif [[ "$ACTIVE_PORT" == "$SLOT_B" ]]; then
  TARGET_PORT="$SLOT_A"
else
  fail "Corrupt active-port state (${ACTIVE_PORT}); expected ${SLOT_A} or ${SLOT_B}"
fi

atomic_symlink() {
  local target="$1"
  local link_path="$2"
  local parent_dir
  parent_dir="$(dirname "$link_path")"
  if [[ "$(uname -s)" == "Linux" ]]; then
    local tmp_link
    tmp_link="${parent_dir}/.tmp-link.$$.$(basename "$link_path")"
    rm -f "$tmp_link"
    ln -s "$target" "$tmp_link"
    mv -Tf "$tmp_link" "$link_path"
  else
    ln -sfn "$target" "$link_path"
  fi
}

atomic_write_file() {
  local dest="$1"
  local content="$2"
  local tmp_file
  tmp_file="${dest}.tmp.$$"
  printf '%s\n' "$content" > "$tmp_file"
  mv -f "$tmp_file" "$dest"
}

export GATETEST_DEPLOY_ROOT="$ROOT"
export GATETEST_RELEASE_SHA="$TARGET_SHA"
export GATETEST_RELEASE_DIR="$TARGET_DIR"
export GATETEST_TARGET_PORT="$TARGET_PORT"
export GATETEST_PREVIOUS_PORT="$ACTIVE_PORT"

if [[ -n "$HEALTH_CMD" ]]; then
  log "verifying rollback target '${TARGET_SHA}' on port ${TARGET_PORT}"
  if ! bash -euo pipefail -c "$HEALTH_CMD"; then
    fail "rollback health check failed for '${TARGET_SHA}' on port ${TARGET_PORT}; live slot untouched"
  fi
fi

atomic_symlink "$TARGET_SHA" "$CURRENT_LINK"
if [[ -n "$OLD_CURRENT" ]]; then
  atomic_symlink "$OLD_CURRENT" "$PREVIOUS_LINK"
fi
atomic_write_file "$ACTIVE_PORT_FILE" "$TARGET_PORT"

if [[ -n "$CUTOVER_CMD" ]]; then
  log "running rollback cutover command for '${TARGET_SHA}' on port ${TARGET_PORT}"
  if ! bash -euo pipefail -c "$CUTOVER_CMD"; then
    log "rollback cutover failed; restoring prior slot state"
    if [[ -n "$OLD_CURRENT" ]]; then
      atomic_symlink "$OLD_CURRENT" "$CURRENT_LINK"
    fi
    atomic_symlink "$TARGET_SHA" "$PREVIOUS_LINK"
    atomic_write_file "$ACTIVE_PORT_FILE" "$ACTIVE_PORT"
    fail "rollback cutover command failed for '${TARGET_SHA}'; prior slot restored"
  fi
fi

log "rollback complete: current=${TARGET_SHA} port=${TARGET_PORT} previous=${OLD_CURRENT:-none}"
