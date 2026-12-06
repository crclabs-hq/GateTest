#!/usr/bin/env bash
# break-glass-deploy.sh — offline break-glass verification & mirror pull-deploy gate (GT-3.9).
#
# Runs scripts/ops/break-glass-deploy-verify.js FIRST and refuses fail-closed on
# BLOCKED (exit 1) or NOT CHECKED (exit 2). Only after verification exits 0 can
# --run-pull-deploy hand off to scripts/deploy/pull-deploy.sh with an explicit
# mirror origin (PULL_DEPLOY_EXPECTED_ORIGIN).
#
# See docs/deploy/BREAK-GLASS-DEPLOY.md and docs/deploy/PULL-DEPLOY.md.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="${GATETEST_APP_DIR:-$(cd "$SCRIPT_DIR/../.." && pwd)}"
VERIFIER_SCRIPT="${BREAK_GLASS_VERIFIER_SCRIPT:-$APP_DIR/scripts/ops/break-glass-deploy-verify.js}"
PULL_DEPLOY_SCRIPT="${BREAK_GLASS_PULL_DEPLOY_SCRIPT:-$APP_DIR/scripts/deploy/pull-deploy.sh}"

usage() {
  cat <<'EOF'
Usage:
  scripts/ops/break-glass-deploy.sh --verify-only [verify|select-lkg|plan-switch] [verifier-args...]
  scripts/ops/break-glass-deploy.sh --run-pull-deploy --mirror-origin <url> [verifier-args...]

Modes:
  --verify-only      Run offline pre-flight verification only and exit 0/1/2 (default)
  --run-pull-deploy  Run offline bundle verification FIRST; only on exit 0 (PASSED),
                     invoke scripts/deploy/pull-deploy.sh with PULL_DEPLOY_EXPECTED_ORIGIN
                     set to --mirror-origin and PULL_DEPLOY_RETRY_NOW=1.
  -h, --help         Show this help text and exit 0

Exit codes:
  0 = PASSED (or pull-deploy succeeded)
  1 = BLOCKED (verification blocked or pull-deploy failed)
  2 = NOT CHECKED (missing input, unreadable artifact, or usage error)
EOF
}

if [ "$#" -eq 0 ]; then
  usage >&2
  exit 2
fi

MODE="verify-only"
MIRROR_ORIGIN=""
VERIFIER_ARGS=()

while [ "$#" -gt 0 ]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --verify-only)
      MODE="verify-only"
      shift
      ;;
    --run-pull-deploy)
      MODE="run-pull-deploy"
      shift
      ;;
    --mirror-origin)
      if [ "$#" -lt 2 ] || [ -z "$2" ]; then
        echo "[break-glass] ERROR: --mirror-origin requires a non-empty URL" >&2
        exit 2
      fi
      MIRROR_ORIGIN="$2"
      shift 2
      ;;
    --mirror-origin=*)
      MIRROR_ORIGIN="${1#--mirror-origin=}"
      if [ -z "$MIRROR_ORIGIN" ]; then
        echo "[break-glass] ERROR: --mirror-origin requires a non-empty URL" >&2
        exit 2
      fi
      shift
      ;;
    *)
      VERIFIER_ARGS+=("$1")
      shift
      ;;
  esac
done

if [ ! -r "$VERIFIER_SCRIPT" ]; then
  echo "[break-glass] NOT CHECKED: verifier script not found at $VERIFIER_SCRIPT" >&2
  exit 2
fi

if [ "${#VERIFIER_ARGS[@]}" -eq 0 ]; then
  echo "[break-glass] NOT CHECKED: no verifier arguments supplied" >&2
  exit 2
fi

if [ "$MODE" = "verify-only" ]; then
  exec node "$VERIFIER_SCRIPT" "${VERIFIER_ARGS[@]}"
fi

if [ -z "$MIRROR_ORIGIN" ]; then
  echo "[break-glass] NOT CHECKED: --run-pull-deploy requires --mirror-origin <url>" >&2
  exit 2
fi

case "$MIRROR_ORIGIN" in
  *$'\n'*|*$'\r'*)
    echo "[break-glass] BLOCKED: --mirror-origin must be a single line" >&2
    exit 1
    ;;
esac

if [ ! -r "$PULL_DEPLOY_SCRIPT" ]; then
  echo "[break-glass] NOT CHECKED: pull-deploy script not found at $PULL_DEPLOY_SCRIPT" >&2
  exit 2
fi

VERIFY_RC=0
if node "$VERIFIER_SCRIPT" "${VERIFIER_ARGS[@]}"; then
  VERIFY_RC=0
else
  VERIFY_RC=$?
fi

if [ "$VERIFY_RC" -ne 0 ]; then
  echo "[break-glass] refusing to invoke pull-deploy.sh (verifier exited $VERIFY_RC)" >&2
  exit "$VERIFY_RC"
fi

CI_SOURCE="${BREAK_GLASS_CI_SOURCE:-github}"
echo "[break-glass] pre-flight verification PASSED; invoking pull-deploy.sh against mirror origin"
PULL_DEPLOY_EXPECTED_ORIGIN="$MIRROR_ORIGIN" \
  PULL_DEPLOY_CI_SOURCE="$CI_SOURCE" \
  PULL_DEPLOY_RETRY_NOW=1 \
  GATETEST_APP_DIR="$APP_DIR" \
  exec bash "$PULL_DEPLOY_SCRIPT"
