#!/usr/bin/env bash
# GateTest Sovereign Verification Appliance — Zero-Egress Linux Installer
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="/opt/gatetest-appliance"
IMAGE_REF=""
DRY_RUN=0

usage() {
  echo "Usage: install.sh [--dry-run] [--dir <install-dir>] [--image <tar-or-tag>]"
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1; shift ;;
    --dir)
      if [ "$#" -lt 2 ]; then echo "ERROR: --dir requires a directory" >&2; exit 1; fi
      INSTALL_DIR="$2"; shift 2 ;;
    --image)
      if [ "$#" -lt 2 ]; then echo "ERROR: --image requires a tar path or tag" >&2; exit 1; fi
      IMAGE_REF="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "ERROR: Unknown option: $1" >&2; usage >&2; exit 1 ;;
  esac
done

HAS_NODE=0
HAS_DOCKER=0
if command -v node >/dev/null; then HAS_NODE=1; fi
if command -v docker >/dev/null; then HAS_DOCKER=1; fi
if [ "$HAS_NODE" -eq 0 ] && [ "$HAS_DOCKER" -eq 0 ]; then
  echo "ERROR: Neither node nor docker found in PATH. Install Node.js 20+ or Docker." >&2
  exit 1
fi

COMPOSE_SRC="${SCRIPT_DIR}/docker-compose.sovereign.yml"
SERVICE_SRC="${SCRIPT_DIR}/gatetest-appliance.service"
if [ ! -f "$COMPOSE_SRC" ] || [ ! -f "$SERVICE_SRC" ]; then
  echo "ERROR: Missing appliance manifests in ${SCRIPT_DIR}" >&2
  exit 1
fi

KEYS_DIR="${INSTALL_DIR}/keys"
PRIV_KEY="${KEYS_DIR}/attestation_ed25519.pem"
PUB_KEY="${KEYS_DIR}/attestation_ed25519.pub.pem"

echo "GateTest Sovereign Appliance Installer (zero-egress mode)"
echo "  Target directory : ${INSTALL_DIR}"
echo "  Runtime detected : node=${HAS_NODE} docker=${HAS_DOCKER}"
if [ -n "$IMAGE_REF" ]; then echo "  Container image  : ${IMAGE_REF}"; fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo "[dry-run] Would create ${KEYS_DIR} (0700) and generate Ed25519 keypair if absent"
  echo "[dry-run] Would copy docker-compose.sovereign.yml and gatetest-appliance.service to ${INSTALL_DIR}"
  if [ -n "$IMAGE_REF" ] && [ -f "$IMAGE_REF" ]; then
    echo "[dry-run] Would load offline image archive: docker load -i ${IMAGE_REF}"
  fi
else
  mkdir -p "$INSTALL_DIR" "$KEYS_DIR"
  chmod 700 "$KEYS_DIR"
  if [ ! -f "$PRIV_KEY" ]; then
    if [ "$HAS_NODE" -eq 1 ]; then
      node -e 'const fs=require("fs"),c=require("crypto");const k=c.generateKeyPairSync("ed25519",{publicKeyEncoding:{type:"spki",format:"pem"},privateKeyEncoding:{type:"pkcs8",format:"pem"}});fs.writeFileSync(process.argv[1],k.privateKey,{mode:0o600});fs.writeFileSync(process.argv[2],k.publicKey,{mode:0o644});' "$PRIV_KEY" "$PUB_KEY"
    elif command -v openssl >/dev/null; then
      openssl genpkey -algorithm ED25519 -out "$PRIV_KEY"
      openssl pkey -in "$PRIV_KEY" -pubout -out "$PUB_KEY"
    else
      echo "ERROR: Cannot generate Ed25519 keypair (need node or openssl)." >&2
      exit 1
    fi
    chmod 600 "$PRIV_KEY"
    chmod 644 "$PUB_KEY"
  fi
  cp "$COMPOSE_SRC" "${INSTALL_DIR}/docker-compose.sovereign.yml"
  cp "$SERVICE_SRC" "${INSTALL_DIR}/gatetest-appliance.service"
  if [ -n "$IMAGE_REF" ] && [ -f "$IMAGE_REF" ] && [ "$HAS_DOCKER" -eq 1 ]; then
    docker load -i "$IMAGE_REF"
  fi
fi

echo ""
echo "Offline verification commands:"
echo "  GATETEST_AIRGAP=1 GATETEST_OFFLINE=1 GATETEST_NO_TELEMETRY=1 make demo-sovereign"
echo "  docker compose -f ${INSTALL_DIR}/docker-compose.sovereign.yml config"
echo "  ls -l ${PRIV_KEY} ${PUB_KEY}"
