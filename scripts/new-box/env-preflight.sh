#!/usr/bin/env bash
# Check that a box's website/.env.local can boot GateTest, WITHOUT printing any
# value. Every check reports a name and a verdict, never the secret.
#
# The env file holds only the BOOTSTRAP set (ADR-007): the names the vault
# itself depends on, which website/app/lib/secrets/reserved.js refuses to store
# in the vault. Everything else (Stripe, the AI key, the mail key) lives in the
# vault and arrives through /var/lib/gatetest/unit-env/platform.env.
# A failing preflight means "do not start the app yet", which is cheaper than a
# crash loop in the journal.
#
# Usage:  bash scripts/new-box/env-preflight.sh [/opt/gatetest/website/.env.local]
# Exit:   0 = ready, 1 = something required is missing or wrong (each listed).
set -uo pipefail

APP_DIR="${GATETEST_APP_DIR:-/opt/gatetest}"
ENV_FILE="${1:-$APP_DIR/website/.env.local}"
FAIL=0

if [ ! -f "$ENV_FILE" ]; then
  echo "FAIL  $ENV_FILE does not exist"
  exit 1
fi

# The env file holds the master key: it must not be readable by other accounts.
mode="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || stat -f '%Lp' "$ENV_FILE")"
case "$mode" in
  600|400) echo "ok    $ENV_FILE mode $mode" ;;
  *) echo "FAIL  $ENV_FILE mode is $mode; must be 600 (it holds the vault master key)"; FAIL=1 ;;
esac

# Read one var's value from the file without exporting or echoing it. The last
# assignment wins, which is what systemd's EnvironmentFile= does.
val() {
  local line
  line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?$1=" "$ENV_FILE" | tail -1)" || true
  line="${line#*=}"
  line="${line%\"}"; line="${line#\"}"
  line="${line%\'}"; line="${line#\'}"
  printf '%s' "$line"
}

MISSING=()
need() { # name, why
  local v; v="$(val "$1")"
  if [ -z "$v" ]; then
    echo "FAIL  $1 missing: $2"; MISSING+=("$1"); FAIL=1
  else
    echo "ok    $1 set (${#v} chars)"
  fi
}

# Every name below is in website/app/lib/secrets/reserved.js (tests/new-box-bootstrap.test.js
# proves it): none can be stored in the vault, so none can come from platform.env.
need DATABASE_URL "the Postgres connection string (bootstrap.sh generates it for the local database)"
need GATETEST_SECRETS_MASTER_KEY "decrypts the vault stored in the database; copy it from the old box, a new one cannot read the migrated rows"
need CRON_SECRET "authenticates the two systemd tick timers to the app"
need SESSION_SECRET "signs customer and admin sessions"
need GATETEST_ADMIN_PASSWORD "derives the admin cookie and the step-up cookie"
if [ -z "$(val GATETEST_ADMIN_USERNAMES)$(val GATETEST_ADMIN_EMAILS)" ]; then
  echo "FAIL  GATETEST_ADMIN_USERNAMES or GATETEST_ADMIN_EMAILS missing: nobody could sign in to /admin"
  MISSING+=("GATETEST_ADMIN_USERNAMES|GATETEST_ADMIN_EMAILS"); FAIL=1
else
  echo "ok    admin allowlist set"
fi

url="$(val DATABASE_URL)"
if [ -n "$url" ]; then
  # Host only: strip the scheme and any user:password@ before looking at it.
  hostpart="${url#*://}"; hostpart="${hostpart##*@}"; dbhost="${hostpart%%[:/]*}"
  case "$dbhost" in
    127.0.0.1|localhost) case "$url" in *host=%2F*|*host=/*) echo "ok    DATABASE_URL points at this box (unix socket, peer auth)" ;; *) echo "ok    DATABASE_URL points at this box (loopback)" ;; esac ;;
    "") echo "FAIL  DATABASE_URL has an empty host (postgresql://role@/db): Node's URL parser rejects it (ERR_INVALID_URL) and the migrate step exits 19. Rewrite it to postgresql://role@localhost/db?host=%2Fvar%2Frun%2Fpostgresql (bootstrap.sh does this on re-run)"; FAIL=1 ;;
    *) echo "note  DATABASE_URL is not loopback: this box is using an external database (the documented rollback), not its own" ;;
  esac
fi

key="$(val GATETEST_SECRETS_MASTER_KEY)"
if [ -n "$key" ] && [ "${#key}" -lt 32 ]; then echo "FAIL  GATETEST_SECRETS_MASTER_KEY shorter than 32 chars (not a usable key)"; FAIL=1; fi

# The web unit binds loopback itself (-H 127.0.0.1); an env file that tries to
# move it is wrong for this box.
for n in HOSTNAME HOST; do
  h="$(val "$n")"
  if [ -n "$h" ] && [ "$h" != "127.0.0.1" ]; then echo "FAIL  $n is set to something other than 127.0.0.1: the app binds loopback only behind Caddy"; FAIL=1; fi
done

if [ -d "$APP_DIR/.git" ]; then
  case "$(git -C "$APP_DIR" remote get-url origin 2>/dev/null | sed 's#//[^/@]*@#//#')" in
    https://gluecron.com/ccantynz/gatetest*) echo "ok    origin is the code of record (Gluecron)" ;;
    *) echo "FAIL  $APP_DIR origin is not the Gluecron code of record"; FAIL=1 ;;
  esac
fi

if [ "$FAIL" -ne 0 ]; then
  echo "preflight: NOT READY"
  [ "${#MISSING[@]}" -eq 0 ] || echo "missing names: ${MISSING[*]}"
  exit 1
fi
echo "preflight: ready"
