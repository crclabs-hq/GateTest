#!/usr/bin/env bash
set -euo pipefail

# GateTest Sovereign External Adversarial Verification Runner
# Runs zero-mock adversarial probes and emits a commit-bound JSON proof artifact.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_PATH="artifacts/wave1-3-external-proof.json"
CORPUS_DIR=""
DOWNLOAD_CORPUS=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --out)
      shift
      if [ "$#" -eq 0 ]; then
        echo "ERROR: --out requires a file path" >&2
        exit 2
      fi
      OUT_PATH="$1"
      ;;
    --out=*)
      OUT_PATH="${1#--out=}"
      ;;
    --corpus-dir)
      shift
      if [ "$#" -eq 0 ]; then
        echo "ERROR: --corpus-dir requires a directory path" >&2
        exit 2
      fi
      CORPUS_DIR="$1"
      ;;
    --corpus-dir=*)
      CORPUS_DIR="${1#--corpus-dir=}"
      ;;
    --download-corpus)
      DOWNLOAD_CORPUS=1
      ;;
    -h|--help)
      echo "Usage: scripts/adversarial-verify.sh [--out <path>] [--corpus-dir <dir>] [--download-corpus]"
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      exit 2
      ;;
  esac
  shift
done

NODE_BIN=""
if command -v node >/dev/null; then
  NODE_BIN="$(command -v node)"
elif [ -x "/opt/homebrew/bin/node" ]; then
  NODE_BIN="/opt/homebrew/bin/node"
else
  echo "ERROR: node executable not found in PATH or /opt/homebrew/bin/node" >&2
  exit 1
fi

TEMP_CORPUS=""
cleanup() {
  if [ -n "$TEMP_CORPUS" ] && [ -d "$TEMP_CORPUS" ]; then
    rm -rf "$TEMP_CORPUS"
  fi
}
trap cleanup EXIT

if [ "$DOWNLOAD_CORPUS" -eq 1 ]; then
  if [ -z "$CORPUS_DIR" ]; then
    TEMP_CORPUS="$(mktemp -d "${TMPDIR:-/tmp}/gt-wp-corpus.XXXXXX")"
    CORPUS_DIR="$TEMP_CORPUS"
  else
    mkdir -p "$CORPUS_DIR"
  fi
  if ! command -v curl >/dev/null || ! command -v unzip >/dev/null; then
    echo "ERROR: --download-corpus requires curl and unzip" >&2
    exit 1
  fi
  for slug in woocommerce contact-form-7 classic-editor; do
    zip_path="${CORPUS_DIR}/${slug}.zip"
    url="https://downloads.wordpress.org/plugin/${slug}.latest-stable.zip"
    echo "[adversarial-verify] Downloading WordPress corpus plugin: ${slug}"
    curl -fsSL "$url" -o "$zip_path"
    unzip -q -o "$zip_path" -d "${CORPUS_DIR}/${slug}"
    rm -f "$zip_path"
  done
fi

echo "[adversarial-verify] Checking shell script syntax (bash -n)"
bash -n "${ROOT_DIR}/scripts/adversarial-verify.sh"
if [ -f "${ROOT_DIR}/.githooks/pre-push" ]; then
  bash -n "${ROOT_DIR}/.githooks/pre-push"
fi

echo "[adversarial-verify] Checking JS/MJS syntax (node --check)"
"$NODE_BIN" --check "${ROOT_DIR}/scripts/adversarial-probes.mjs"
"$NODE_BIN" --check "${ROOT_DIR}/scripts/enforce-goal-guardrails.mjs"

PROBE_ARGS=("${ROOT_DIR}/scripts/adversarial-probes.mjs" "--all" "--out=${OUT_PATH}")
if [ -n "$CORPUS_DIR" ]; then
  PROBE_ARGS+=("--corpus-dir=${CORPUS_DIR}")
fi

echo "[adversarial-verify] Running zero-mock adversarial probes"
if "$NODE_BIN" "${PROBE_ARGS[@]}"; then
  echo "[adversarial-verify] All adversarial probes PASSED"
else
  rc=$?
  echo "[adversarial-verify] Adversarial probes FAILED (exit=${rc})" >&2
  exit "$rc"
fi
