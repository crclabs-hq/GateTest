#!/usr/bin/env bash
# Neon -> own PostgreSQL. Reads SOURCE_DATABASE_URL / TARGET_DATABASE_URL from
# the environment (never arguments, never echoed) and hands off to the node
# implementation. Flag: --dry-run (source read-only report; TARGET not needed).
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
command -v node >/dev/null 2>&1 || { echo "missing tool: node" >&2; exit 2; }
if [ -z "${PG_BIN_DIR:-}" ]; then
  for tool in psql pg_dump pg_restore; do
    command -v "$tool" >/dev/null 2>&1 || { echo "missing tool: $tool (install the PostgreSQL client, or set PG_BIN_DIR)" >&2; exit 2; }
  done
fi
: "${SOURCE_DATABASE_URL:?SOURCE_DATABASE_URL must be set in the environment}"
if [ "${1:-}" != "--dry-run" ]; then : "${TARGET_DATABASE_URL:?TARGET_DATABASE_URL must be set in the environment}"; fi
exec node "$here/neon-to-local.js" "$@"
