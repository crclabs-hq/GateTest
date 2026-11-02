#!/usr/bin/env bash
# Turn a FRESH Ubuntu 24.04 box into GateTest's production host (`gatetest-1`),
# from git. ADR-009 (docs/plans/ADR-009-own-box-own-database.md) is the design;
# this is its stage 1. Modeled on AlecRae's scripts/new-box/bootstrap.sh.
#
# Pulls only from: Ubuntu's apt mirrors, Caddy's apt repo, nodejs.org (the
# pinned Node tarball, checked against a pinned sha256 AND the published
# SHASUMS256.txt), and Gluecron (the code). Nothing from GitHub.
#
# Usage, as root on the new box (the deploy token is read from the terminal,
# never from argv or the environment, so it stays out of `ps` and history):
#   SITE_HOST=<public hostname> ACME_EMAIL=<ops address> bash bootstrap.sh
#
# It does NOT: restore or migrate data (ADR-009 stage 3), type any secret
# (the master key and the other bootstrap names are keyboard -> box, Craig's
# hands), start the app before env-preflight passes, start Caddy before DNS
# points here, or touch DNS. It prints no secret and no address.
#
# Re-runnable: every step checks before it changes anything.
set -euo pipefail

REPO_URL="https://gluecron.com/ccantynz/gatetest.git"
APP_DIR="${GATETEST_APP_DIR:-/opt/gatetest}"
ENV_FILE="$APP_DIR/website/.env.local"
TOKEN_FILE="/etc/gatetest/gluecron-ci-read.token"
DB_NAME="gatetest"
DB_ROLE="gatetest"
NODE_VERSION="22.23.4"
# From https://nodejs.org/dist/v22.23.4/SHASUMS256.txt (re-read when bumping).
NODE_SHA256_X64="1805bcd35e6815559bd2eb97db438d3fdb0eb3a5e6a977b7c1badca76337e9ce"
NODE_SHA256_ARM64="6287aa46b6c375d816e63ae66d024fbbfd70404825aabdfdf898a970871d2f4b"

step() { printf '\n\033[1;32m> %s\033[0m\n' "$1"; }
die()  { printf '\n\033[1;31mx %s\033[0m\n' "$1" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root"
. /etc/os-release
[ "${ID:-}" = "ubuntu" ] && [ "${VERSION_ID:-}" = "24.04" ] || die "expected Ubuntu 24.04, found ${PRETTY_NAME:-unknown}"
: "${SITE_HOST:?set SITE_HOST (the public hostname Caddy serves)}"
: "${ACME_EMAIL:?set ACME_EMAIL (where Let's Encrypt sends expiry notices)}"

step "1/10 packages (apt)"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q git ufw postgresql postgresql-client unattended-upgrades curl ca-certificates \
  gnupg debian-keyring debian-archive-keyring apt-transport-https jq gpg xz-utils openssl build-essential python3 sudo
pg_major="$(pg_lsclusters -h | awk 'NR==1{print $1}')"
[ "$pg_major" = "16" ] || die "expected PostgreSQL 16 from Ubuntu 24.04, found '${pg_major:-none}'"

step "2/10 Caddy (official apt repo): the single public front door"
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -q && apt-get install -y -q caddy
fi
caddy version

step "3/10 Node ${NODE_VERSION} from nodejs.org (sha256-checked twice)"
have_node=""
if [ -x /usr/local/bin/node ]; then have_node="$(/usr/local/bin/node --version)"; fi
if [ "$have_node" != "v$NODE_VERSION" ]; then
  case "$(uname -m)" in
    x86_64)  arch="x64";   want="$NODE_SHA256_X64" ;;
    aarch64) arch="arm64"; want="$NODE_SHA256_ARM64" ;;
    *) die "unsupported arch $(uname -m)" ;;
  esac
  name="node-v${NODE_VERSION}-linux-${arch}.tar.xz"
  tmp="$(mktemp -d)"
  curl -fsSL -o "$tmp/$name" "https://nodejs.org/dist/v${NODE_VERSION}/${name}"
  curl -fsSL -o "$tmp/SHASUMS256.txt" "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt"
  got="$(sha256sum "$tmp/$name" | cut -d' ' -f1)"
  [ "$got" = "$want" ] || die "Node tarball does not match the pinned sha256 (got $got)"
  grep -qx "$want  $name" "$tmp/SHASUMS256.txt" || die "the pinned sha256 is not the one nodejs.org publishes for $name"
  rm -rf "/opt/node-v${NODE_VERSION}"
  mkdir -p "/opt/node-v${NODE_VERSION}"
  tar -xJf "$tmp/$name" -C "/opt/node-v${NODE_VERSION}" --strip-components=1
  rm -rf "$tmp"
  for b in node npm npx; do ln -sf "/opt/node-v${NODE_VERSION}/bin/$b" "/usr/local/bin/$b"; done
fi
/usr/local/bin/node --version
# The deploy refuses a Node below website/package.json engines.node (exit 17).

step "4/10 directories"
install -d -m 0755 "$APP_DIR"
install -d -m 0700 /etc/gatetest /var/lib/gatetest /var/lib/gatetest/unit-env
install -d -o root -g postgres -m 0751 /var/backups/gatetest

step "5/10 SSH: keys only (refuses to lock you out)"
[ -s /root/.ssh/authorized_keys ] || die "/root/.ssh/authorized_keys is empty: add your key first, or password login would be switched off with no way in"
install -d /etc/ssh/sshd_config.d
cat > /etc/ssh/sshd_config.d/10-gatetest.conf <<'CONF'
# Managed by scripts/new-box/bootstrap.sh
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
CONF
sshd -t && systemctl reload ssh

step "6/10 firewall (ufw): 22, 80, 443 only"
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow 22/tcp >/dev/null
ufw allow 80/tcp >/dev/null
ufw allow 443/tcp >/dev/null
ufw --force enable >/dev/null
ufw status verbose | sed -n '1,12p'
systemctl enable --now unattended-upgrades >/dev/null

step "7/10 code from Gluecron (read-only deploy token, terminal only)"
if [ ! -s "$TOKEN_FILE" ]; then
  printf 'Paste the READ-ONLY Gluecron deploy token, then Enter: ' >&2
  IFS= read -rs token < /dev/tty; echo >&2
  [ -n "$token" ] || die "no token"
  # umask in a subshell ONLY: a bare `umask 077` leaked into the clone on
  # AlecRae's box and made every code file root-only.
  ( umask 077; printf '%s\n' "$token" > "$TOKEN_FILE" )
  unset token
fi
chmod 600 "$TOKEN_FILE"
# The one credential helper pull-deploy.sh documents (docs/deploy/PULL-DEPLOY.md):
# the token is read from the file at fetch time, never written into a URL.
HELPER='!f() { test "$1" = get || exit 0; echo username=deploy; printf password=; tr -d "[:space:]" < /etc/gatetest/gluecron-ci-read.token; echo; }; f'
if [ ! -d "$APP_DIR/.git" ]; then
  GIT_TERMINAL_PROMPT=0 git -c "credential.https://gluecron.com.helper=$HELPER" clone "$REPO_URL" "$APP_DIR.clone"
  shopt -s dotglob; mv "$APP_DIR.clone"/* "$APP_DIR"/; shopt -u dotglob; rmdir "$APP_DIR.clone"
fi
git -C "$APP_DIR" config --replace-all credential.https://gluecron.com.helper "$HELPER"
git -C "$APP_DIR" remote set-url origin "$REPO_URL"
if ! git config --system --get-all safe.directory | grep -qxF "$APP_DIR"; then
  git config --system --add safe.directory "$APP_DIR"
fi

step "8/10 Postgres 16: loopback only, generated password written to the env file"
install -d -m 0755 "$APP_DIR/website"
touch "$ENV_FILE"; chmod 600 "$ENV_FILE"
install -d /etc/postgresql/16/main/conf.d
cat > /etc/postgresql/16/main/conf.d/10-gatetest.conf <<'CONF'
# Managed by scripts/new-box/bootstrap.sh: this database is for the app on this box only.
listen_addresses = '127.0.0.1'
CONF
systemctl restart postgresql
if ! grep -qE '^[[:space:]]*DATABASE_URL=' "$ENV_FILE"; then
  pgpass="$(openssl rand -hex 32)"
  # The password goes to psql on stdin and to the env file, never to a terminal.
  if sudo -u postgres psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='${DB_ROLE}'" | grep -q 1; then
    printf "ALTER ROLE %s PASSWORD '%s';\n" "$DB_ROLE" "$pgpass" | sudo -u postgres psql -q
  else
    printf "CREATE ROLE %s LOGIN PASSWORD '%s';\n" "$DB_ROLE" "$pgpass" | sudo -u postgres psql -q
  fi
  sudo -u postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname='${DB_NAME}'" | grep -q 1 \
    || sudo -u postgres createdb -O "$DB_ROLE" "$DB_NAME"
  printf 'DATABASE_URL=postgresql://%s:%s@127.0.0.1:5432/%s\n' "$DB_ROLE" "$pgpass" "$DB_NAME" >> "$ENV_FILE"
  unset pgpass
fi
# No Redis: nothing in the app speaks to one (queue and locks are Postgres).

step "9/10 units, Caddy config, timers"
SD=/etc/systemd/system
install -m 0644 "$APP_DIR/infra/systemd/gatetest-web.service" "$SD/"
for t in db-backup db-verify; do
  install -m 0644 "$APP_DIR/infra/systemd/gatetest-$t.service" "$SD/"
  install -m 0644 "$APP_DIR/infra/systemd/gatetest-$t.timer" "$SD/"
done
install -m 0755 "$APP_DIR/scripts/gatetest-db-backup.sh" /usr/local/sbin/gatetest-db-backup.sh
install -m 0755 "$APP_DIR/scripts/new-box/db-fingerprint.sh" /usr/local/sbin/gatetest-db-fingerprint.sh
# Ticks, pull-deploy and the secrets-apply watcher: the existing installers own
# their units; this box only adds drop-ins for what differs (loopback, in place).
GATETEST_APP_DIR="$APP_DIR" bash "$APP_DIR/scripts/deploy/install-pull-deploy.sh"
GATETEST_APP_DIR="$APP_DIR" bash "$APP_DIR/scripts/deploy/install-secrets.sh"
for u in tick watches; do
  cp "$APP_DIR/scripts/deploy/systemd/gatetest-$u.service" "$APP_DIR/scripts/deploy/systemd/gatetest-$u.timer" "$SD/"
  install -d "$SD/gatetest-$u.service.d"
  install -m 0644 "$APP_DIR/infra/systemd/gatetest-$u.service.d-10-own-box.conf" "$SD/gatetest-$u.service.d/10-own-box.conf"
done
for u in pull-deploy secrets-apply; do
  install -d "$SD/gatetest-$u.service.d"
  install -m 0644 "$APP_DIR/infra/systemd/gatetest-$u.service.d-10-own-box.conf" "$SD/gatetest-$u.service.d/10-own-box.conf"
done
install -d /etc/systemd/system/caddy.service.d
printf '[Service]\nEnvironment=ACME_EMAIL=%s\nEnvironment=SITE_HOST=%s\n' "$ACME_EMAIL" "$SITE_HOST" > /etc/systemd/system/caddy.service.d/10-gatetest.conf
install -m 0644 "$APP_DIR/infra/caddy/Caddyfile" /etc/caddy/Caddyfile
systemctl daemon-reload
ACME_EMAIL="$ACME_EMAIL" SITE_HOST="$SITE_HOST" caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null
# Do NOT start Caddy with this config before DNS points here: every ACME
# attempt would fail and Let's Encrypt rate-limits failed validations.
systemctl stop caddy
systemctl enable caddy gatetest-web >/dev/null
systemctl enable --now gatetest-db-backup.timer gatetest-db-verify.timer >/dev/null
# The tick timers and the pull-deploy timer start only after the app is
# serving (ADR-009 stage 3); install-pull-deploy.sh enabled the deploy timer.
systemctl disable --now gatetest-pull-deploy.timer >/dev/null 2>&1 || true

step "10/10 preflight"
if bash "$APP_DIR/scripts/new-box/env-preflight.sh" "$ENV_FILE"; then
  echo
  echo "Ready for ADR-009 stage 3 (data migration and verification)."
else
  echo
  echo "Bootstrap done. The env file still needs the names listed above, typed on this box (ADR-009 stage 2)."
  echo "Do NOT start gatetest-web, the tick timers or the pull-deploy timer yet."
fi
