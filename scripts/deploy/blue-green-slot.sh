#!/usr/bin/env bash
# blue-green-slot.sh — Zero-downtime dual-slot blue/green cutover for GateTest.
#
# Manages immutable releases under <root>/releases/<sha> with atomic per-slot
# symlinks (`slot-3001`, `slot-3002`), `current`, and `previous` symlinks plus
# <root>/state/active-port (3001 <-> 3002), pruning old verified releases beyond
# the last 5 verified slots.
#
# Fail-closed: points standby `releases/slot-<port>` -> <sha> and runs
# --health-cmd BEFORE mutating `current`, `previous`, or `state/active-port`.
# On health or cutover failure, restores all prior slot/symlink/port state.
set -euo pipefail

ROOT=""
SHA=""
HEALTH_CMD=""
CUTOVER_CMD=""
KEEP_RELEASES="5"
SLOT_A="3001"
SLOT_B="3002"

log() { printf '[blue-green] %s\n' "$*"; }
fail() { printf '[blue-green] ERROR: %s\n' "$*" >&2; exit 1; }
usage() {
  printf 'Usage: blue-green-slot.sh --root <dir> --sha <sha> --health-cmd <cmd> [--cutover-cmd <cmd>] [--keep <n>]\n' >&2
  exit 2
}

is_valid_sha() {
  local candidate="$1"
  [[ "$candidate" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ ]] || return 1
  [[ "$candidate" != *".."* ]] || return 1
  case "$candidate" in
    current|previous|slot-3001|slot-3002|"slot-${SLOT_A}"|"slot-${SLOT_B}") return 1 ;;
  esac
  return 0
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --root) [[ $# -ge 2 ]] || usage; ROOT="$2"; shift 2 ;;
    --root=*) ROOT="${1#--root=}"; shift ;;
    --sha) [[ $# -ge 2 ]] || usage; SHA="$2"; shift 2 ;;
    --sha=*) SHA="${1#--sha=}"; shift ;;
    --health-cmd) [[ $# -ge 2 ]] || usage; HEALTH_CMD="$2"; shift 2 ;;
    --health-cmd=*) HEALTH_CMD="${1#--health-cmd=}"; shift ;;
    --cutover-cmd) [[ $# -ge 2 ]] || usage; CUTOVER_CMD="$2"; shift 2 ;;
    --cutover-cmd=*) CUTOVER_CMD="${1#--cutover-cmd=}"; shift ;;
    --keep) [[ $# -ge 2 ]] || usage; KEEP_RELEASES="$2"; shift 2 ;;
    --keep=*) KEEP_RELEASES="${1#--keep=}"; shift ;;
    --help|-h) usage ;;
    *) fail "Unknown argument: $1" ;;
  esac
done

[[ -n "$ROOT" ]] || fail "Missing required --root <dir>"
[[ -n "$SHA" ]] || fail "Missing required --sha <sha>"
[[ -n "$HEALTH_CMD" ]] || fail "Missing required --health-cmd <cmd>"
is_valid_sha "$SHA" || fail "Invalid release sha: $SHA"

if [[ ! "$KEEP_RELEASES" =~ ^[0-9]+$ || "$KEEP_RELEASES" -lt 2 ]]; then
  fail "Invalid --keep value: $KEEP_RELEASES (must be integer >= 2)"
fi

RELEASES_DIR="${ROOT}/releases"
STATE_DIR="${ROOT}/state"
RELEASE_DIR="${RELEASES_DIR}/${SHA}"
CURRENT_LINK="${RELEASES_DIR}/current"
PREVIOUS_LINK="${RELEASES_DIR}/previous"
ACTIVE_PORT_FILE="${STATE_DIR}/active-port"
HISTORY_FILE="${STATE_DIR}/release-history"

[[ -d "$RELEASE_DIR" && ! -L "$RELEASE_DIR" ]] || fail "Release directory does not exist: $RELEASE_DIR"

atomic_symlink() {
  local target="$1"
  local link_path="$2"
  local parent_dir tmp_link
  parent_dir="$(dirname -- "$link_path")"
  tmp_link="${parent_dir}/.tmp-link.$$.$(basename -- "$link_path")"
  rm -f -- "$tmp_link"
  ln -s -- "$target" "$tmp_link"
  if [[ "$(uname -s)" == "Linux" ]]; then
    mv -Tf -- "$tmp_link" "$link_path"
  else
    mv -hf -- "$tmp_link" "$link_path"
  fi
}

atomic_write_file() {
  local dest="$1"
  local content="$2"
  local tmp_file="${dest}.tmp.$$"
  printf '%s\n' "$content" > "$tmp_file"
  mv -f -- "$tmp_file" "$dest"
}

ACTIVE_PORT=""
if [[ -f "$ACTIVE_PORT_FILE" ]]; then
  ACTIVE_PORT="$(tr -d '[:space:]' < "$ACTIVE_PORT_FILE")"
  if [[ "$ACTIVE_PORT" != "$SLOT_A" && "$ACTIVE_PORT" != "$SLOT_B" ]]; then
    fail "Corrupt active-port state (${ACTIVE_PORT}); expected ${SLOT_A} or ${SLOT_B}"
  fi
fi

if [[ -z "$ACTIVE_PORT" || "$ACTIVE_PORT" == "$SLOT_B" ]]; then
  TARGET_PORT="$SLOT_A"
else
  TARGET_PORT="$SLOT_B"
fi

SLOT_LINK="${RELEASES_DIR}/slot-${TARGET_PORT}"
OLD_SLOT_TARGET=""
if [[ -L "$SLOT_LINK" ]]; then
  OLD_SLOT_TARGET="$(readlink -- "$SLOT_LINK")"
fi

OLD_CURRENT=""
if [[ -L "$CURRENT_LINK" ]]; then
  OLD_CURRENT="$(readlink -- "$CURRENT_LINK")"
fi

OLD_PREVIOUS=""
if [[ -L "$PREVIOUS_LINK" ]]; then
  OLD_PREVIOUS="$(readlink -- "$PREVIOUS_LINK")"
fi

restore_slot_link() {
  if [[ -n "$OLD_SLOT_TARGET" ]]; then
    atomic_symlink "$OLD_SLOT_TARGET" "$SLOT_LINK"
  else
    rm -f -- "$SLOT_LINK"
  fi
}

# Point standby slot symlink to candidate release BEFORE health check so
# gatetest-staging-web@${TARGET_PORT}.service boots the candidate release cleanly.
atomic_symlink "$SHA" "$SLOT_LINK"

export GATETEST_DEPLOY_ROOT="$ROOT"
export GATETEST_RELEASE_SHA="$SHA"
export GATETEST_RELEASE_DIR="$RELEASE_DIR"
export GATETEST_TARGET_PORT="$TARGET_PORT"
export GATETEST_PREVIOUS_PORT="$ACTIVE_PORT"
export GATETEST_SLOT_LINK="$SLOT_LINK"

log "verifying standby release '${SHA}' on port ${TARGET_PORT} before cutover"
if ! bash -euo pipefail -c "$HEALTH_CMD"; then
  restore_slot_link
  fail "health check failed for '${SHA}' on port ${TARGET_PORT}; live slot untouched"
fi

mkdir -p -- "$STATE_DIR"

if [[ -n "$OLD_CURRENT" && "$OLD_CURRENT" != "$SHA" ]]; then
  atomic_symlink "$OLD_CURRENT" "$PREVIOUS_LINK"
fi
atomic_symlink "$SHA" "$CURRENT_LINK"
atomic_write_file "$ACTIVE_PORT_FILE" "$TARGET_PORT"

if [[ -n "$CUTOVER_CMD" ]]; then
  log "running cutover command for '${SHA}' on port ${TARGET_PORT}"
  if ! bash -euo pipefail -c "$CUTOVER_CMD"; then
    log "cutover command failed; restoring prior slot state"
    if [[ -n "$OLD_CURRENT" ]]; then
      atomic_symlink "$OLD_CURRENT" "$CURRENT_LINK"
    else
      rm -f -- "$CURRENT_LINK"
    fi
    if [[ -n "$OLD_PREVIOUS" ]]; then
      atomic_symlink "$OLD_PREVIOUS" "$PREVIOUS_LINK"
    else
      rm -f -- "$PREVIOUS_LINK"
    fi
    if [[ -n "$ACTIVE_PORT" ]]; then
      atomic_write_file "$ACTIVE_PORT_FILE" "$ACTIVE_PORT"
    else
      rm -f -- "$ACTIVE_PORT_FILE"
    fi
    restore_slot_link
    fail "cutover command failed for '${SHA}'; prior slot restored"
  fi
fi

# Update verified release history and prune verified slots beyond KEEP_RELEASES.
# Every history line is strictly validated with is_valid_sha before keep/prune,
# and current, previous, slot-3001, and slot-3002 targets are always protected.
HISTORY_TMP="${HISTORY_FILE}.tmp.$$"
: > "$HISTORY_TMP"
if [[ -f "$HISTORY_FILE" ]]; then
  while IFS= read -r entry; do
    if is_valid_sha "$entry" && [[ "$entry" != "$SHA" && -d "${RELEASES_DIR}/${entry}" && ! -L "${RELEASES_DIR}/${entry}" ]]; then
      printf '%s\n' "$entry" >> "$HISTORY_TMP"
    fi
  done < "$HISTORY_FILE"
fi
printf '%s\n' "$SHA" >> "$HISTORY_TMP"

HISTORY_LIST=()
while IFS= read -r line; do
  if is_valid_sha "$line"; then
    HISTORY_LIST+=("$line")
  fi
done < "$HISTORY_TMP"

TOTAL_HIST="${#HISTORY_LIST[@]}"
START_IDX=0
if [[ "$TOTAL_HIST" -gt "$KEEP_RELEASES" ]]; then
  START_IDX=$((TOTAL_HIST - KEEP_RELEASES))
fi

NEW_PREVIOUS=""
if [[ -L "$PREVIOUS_LINK" ]]; then
  NEW_PREVIOUS="$(readlink -- "$PREVIOUS_LINK")"
fi
SLOT_A_TARGET=""
if [[ -L "${RELEASES_DIR}/slot-${SLOT_A}" ]]; then
  SLOT_A_TARGET="$(readlink -- "${RELEASES_DIR}/slot-${SLOT_A}")"
fi
SLOT_B_TARGET=""
if [[ -L "${RELEASES_DIR}/slot-${SLOT_B}" ]]; then
  SLOT_B_TARGET="$(readlink -- "${RELEASES_DIR}/slot-${SLOT_B}")"
fi

is_protected_release() {
  local name="$1"
  [[ "$name" == "$SHA" || "$name" == "$NEW_PREVIOUS" || "$name" == "$SLOT_A_TARGET" || "$name" == "$SLOT_B_TARGET" ]]
}

TRIMMED_TMP="${HISTORY_FILE}.trimmed.$$"
: > "$TRIMMED_TMP"
idx=0
while [[ "$idx" -lt "$TOTAL_HIST" ]]; do
  rel_name="${HISTORY_LIST[$idx]}"
  if [[ "$idx" -lt "$START_IDX" ]] && ! is_protected_release "$rel_name"; then
    if is_valid_sha "$rel_name"; then
      expired_path="${RELEASES_DIR}/${rel_name}"
      if [[ -d "$expired_path" && ! -L "$expired_path" ]]; then
        log "pruning old verified release '${rel_name}'"
        rm -rf -- "$expired_path"
      fi
    fi
  else
    printf '%s\n' "$rel_name" >> "$TRIMMED_TMP"
  fi
  idx=$((idx + 1))
done
rm -f -- "$HISTORY_TMP"
mv -f -- "$TRIMMED_TMP" "$HISTORY_FILE"

log "cutover complete: current=${SHA} port=${TARGET_PORT} slot=slot-${TARGET_PORT} previous=${NEW_PREVIOUS:-none}"
