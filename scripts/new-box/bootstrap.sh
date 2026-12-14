#!/usr/bin/env bash
# Turn a FRESH Ubuntu 24.04 box into a GateTest host, from git. ADR-009
# (docs/plans/ADR-009-own-box-own-database.md) is the design; its section "Host
# hardening" justifies every control below. Modeled on AlecRae's
# scripts/new-box/bootstrap.sh.
#
#   --role app      (default) gatetest-1: the web app, PostgreSQL, Caddy
#   --role backup   gatetest-backup-1: receives encrypted dumps and nothing else
#
# Run as root, from a checkout of this repo (or an extracted `git archive`):
#   app:    SITE_HOST=<public hostname> ACME_EMAIL=<ops address> bash scripts/new-box/bootstrap.sh
#   backup: BACKUP_SENDER_PUBKEY_FILE=<file with gatetest-1's backup PUBLIC key> \
#           BACKUP_RECIPIENT_PUBKEY_FILE=<the PUBLIC recipient key, armored> \
#           BACKUP_RECIPIENT_FPR=<its 40-hex fingerprint, checked against the file> \
#           bash scripts/new-box/bootstrap.sh --role backup
# Optional on either role: SSH_EXTRA_USERS="name ..." (extra sshd AllowUsers).
#
# Pulls only from Ubuntu's apt mirrors, Caddy's apt repo (app), nodejs.org (the
# pinned, checksummed and signature-checked Node tarball) and Gluecron (the
# code). Never `curl | bash`; nothing from GitHub. It does NOT restore data,
# type any secret, start the app before env-preflight passes, start Caddy before
# DNS points here, or touch DNS. It prints no secret and no address.
# Re-runnable: every step checks before it changes anything.
set -euo pipefail

ROLE="app"
while [ $# -gt 0 ]; do
  case "$1" in
    --role) ROLE="${2:-}"; shift 2 ;;
    --role=*) ROLE="${1#--role=}"; shift ;;
    *) printf 'unknown argument: %s\nusage: bootstrap.sh [--role app|backup]\n' "$1" >&2; exit 2 ;;
  esac
done
case "$ROLE" in app|backup) ;; *) echo "--role must be app or backup" >&2; exit 2 ;; esac

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=scripts/new-box/lib-harden.sh
. "$REPO_ROOT/scripts/new-box/lib-harden.sh"
# shellcheck source=scripts/new-box/lib-nft.sh
. "$REPO_ROOT/scripts/new-box/lib-nft.sh"
# shellcheck source=scripts/new-box/lib-serving.sh
. "$REPO_ROOT/scripts/new-box/lib-serving.sh"

# GATETEST_REPO_URL exists only so the Docker proof can clone a local copy.
REPO_URL="${GATETEST_REPO_URL:-https://gluecron.com/ccantynz/gatetest.git}"
APP_DIR="${GATETEST_APP_DIR:-/opt/gatetest}"
ENV_FILE="$APP_DIR/website/.env.local"
TOKEN_FILE="/etc/gatetest/gluecron-ci-read.token"
APP_USER="gatetest"
DB_NAME="gatetest"
DB_ROLE="gatetest"
NODE_VERSION="22.23.5"
# From https://nodejs.org/dist/v22.23.5/SHASUMS256.txt (re-read when bumping).
NODE_SHA256_X64="cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8"
NODE_SHA256_ARM64="2babb9eb5264860d540849f4b064a6fbdebcdc323657d9d382ce23d313fd5e09"

[ "$(id -u)" -eq 0 ] || die "run as root"
. /etc/os-release
[ "${ID:-}" = "ubuntu" ] && [ "${VERSION_ID:-}" = "24.04" ] || die "expected Ubuntu 24.04, found ${PRETTY_NAME:-unknown}"

# ---- backup role ---------------------------------------------------------------
role_backup() {
  local pub="${BACKUP_SENDER_PUBKEY_FILE:?set BACKUP_SENDER_PUBKEY_FILE (the app box backup PUBLIC key)}"
  local fpr="${BACKUP_RECIPIENT_FPR:?set BACKUP_RECIPIENT_FPR (40-hex fingerprint of the recipient PUBLIC key)}"
  local rpub="${BACKUP_RECIPIENT_PUBKEY_FILE:?set BACKUP_RECIPIENT_PUBKEY_FILE (the recipient PUBLIC key, armored)}"
  local base=/var/lib/gatetest-backup line got
  [[ "$fpr" =~ ^[0-9A-Fa-f]{40}$ ]] || die "BACKUP_RECIPIENT_FPR must be 40 hex characters"
  [ "$(wc -l < "$pub")" -le 1 ] && ssh-keygen -l -f "$pub" >/dev/null 2>&1 || die "BACKUP_SENDER_PUBKEY_FILE must hold exactly one valid public key"
  got="$(gpg --show-keys --with-colons "$rpub" 2>/dev/null | awk -F: '$1=="fpr"{print $10; exit}')"
  [ "$got" = "$(printf '%s' "$fpr" | tr 'a-f' 'A-F')" ] || die "BACKUP_RECIPIENT_PUBKEY_FILE is not the key with fingerprint BACKUP_RECIPIENT_FPR"
  grep -q '^ssh-ed25519 ' "$pub" || die "the sender key must be ed25519"

  harden_all 22/tcp
  step "backup: user, directories, receive-only SSH key"
  id gatetest-backup >/dev/null 2>&1 || useradd --system --no-create-home --home-dir "$base" --shell /bin/sh --user-group gatetest-backup
  usermod -p '*' gatetest-backup   # no password, but key login stays possible
  install -d -m 0755 -o root -g root "$base"
  install -d -m 0700 -o gatetest-backup -g gatetest-backup "$base/inbox"
  install -d -m 0750 -o root -g gatetest-backup "$base/vault"
  install -d -m 0700 -o root -g root "$base/rejected" /etc/gatetest-backup
  printf 'RECIPIENT_FPR=%s\nRETENTION_DAYS=35\nMIN_KEEP=7\n' "$(printf '%s' "$fpr" | tr 'a-f' 'A-F')" > /etc/gatetest-backup/backup.conf
  install -m 0644 "$rpub" /etc/gatetest-backup/recipient.asc
  chmod 0644 /etc/gatetest-backup/backup.conf
  install -m 0755 "$REPO_ROOT/scripts/new-box/backup-receive.sh" /usr/local/sbin/gatetest-backup-receive
  install -m 0755 "$REPO_ROOT/scripts/new-box/backup-ingest.sh" /usr/local/sbin/gatetest-backup-ingest
  # Root-owned key file, so the user cannot rewrite its own forced command.
  line="restrict,command=\"/usr/local/sbin/gatetest-backup-receive\" $(cat "$pub")"
  printf '%s\n' "$line" > /etc/ssh/gatetest-backup.authorized_keys
  chmod 0644 /etc/ssh/gatetest-backup.authorized_keys
  SSH_EXTRA_USERS="${SSH_EXTRA_USERS:+$SSH_EXTRA_USERS }gatetest-backup" harden_ssh "${SSH_EXTRA_USERS:+$SSH_EXTRA_USERS }gatetest-backup"
  if ! grep -q '^Match User gatetest-backup' /etc/ssh/sshd_config.d/10-gatetest.conf; then
    printf 'Match User gatetest-backup\n  AuthorizedKeysFile /etc/ssh/gatetest-backup.authorized_keys\n  PermitTTY no\n  X11Forwarding no\n  AllowTcpForwarding no\n' >> /etc/ssh/sshd_config.d/10-gatetest.conf
    sshd -t && systemctl try-reload-or-restart ssh
  fi
  step "backup: sealer and age-based pruner (root, on this box only)"
  local u
  for u in service path timer; do put "infra/backup-box/gatetest-backup-ingest.$u" "/etc/systemd/system/gatetest-backup-ingest.$u" 0644; done
  systemctl daemon-reload
  systemctl enable --now gatetest-backup-ingest.path gatetest-backup-ingest.timer >/dev/null
  echo
  echo "Backup box ready. Public values to hand to gatetest-1 (scripts/new-box/offbox-enroll.sh):"
  ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub | awk '{print "  ssh host key fingerprint: " $2}'
  echo "The recipient PRIVATE key stays with Craig (Mac or password manager); this box holds ciphertext only."
}

if [ "$ROLE" = "backup" ]; then role_backup; exit 0; fi

# ---- app role ------------------------------------------------------------------
: "${SITE_HOST:?set SITE_HOST (the public hostname Caddy serves)}"
: "${ACME_EMAIL:?set ACME_EMAIL (the address the ACME CA sends certificate expiry notices to)}"

harden_all 22/tcp 80/tcp 443/tcp

step "app: packages (apt)"
apt-get install -y -q git curl gnupg debian-keyring debian-archive-keyring \
  apt-transport-https jq xz-utils build-essential python3 polkitd nftables
# A dbus daemon that was already running does not know polkitd's bus policy until
# it is reloaded; without this polkitd cannot own its name and every restart the
# deploy asks for is refused.
systemctl reload dbus
systemctl restart polkit

step "app: PostgreSQL 17 (apt.postgresql.org, key fetched as data and pinned by fingerprint)"
# Production runs 17 (ADR-009); Ubuntu 24.04 ships 16, which cannot restore a 17 dump.
PGDG_KEY=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc
PGDG_FPR=B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8
pgdg_fpr() { gpg --show-keys --with-colons "$1" 2>/dev/null | awk -F: '/^fpr/{print $10; exit}'; }
if [ "$(pgdg_fpr "$PGDG_KEY")" != "$PGDG_FPR" ]; then
  pgdg_tmp="$(mktemp -d)"
  curl -fsSL -o "$pgdg_tmp/pgdg.asc" https://www.postgresql.org/media/keys/ACCC4CF8.asc
  [ "$(pgdg_fpr "$pgdg_tmp/pgdg.asc")" = "$PGDG_FPR" ] || { rm -rf "$pgdg_tmp"; die "PostgreSQL apt signing key fingerprint does not match the pinned value"; }
  install -d -m 0755 /usr/share/postgresql-common/pgdg
  install -m 0644 "$pgdg_tmp/pgdg.asc" "$PGDG_KEY"
  rm -rf "$pgdg_tmp"
fi
pgdg_line="deb [signed-by=$PGDG_KEY] https://apt.postgresql.org/pub/repos/apt noble-pgdg main"
if [ "$(cat /etc/apt/sources.list.d/pgdg.list 2>/dev/null)" != "$pgdg_line" ]; then
  echo "$pgdg_line" > /etc/apt/sources.list.d/pgdg.list
  apt-get update -q
fi
apt-get install -y -q postgresql-17 postgresql-client-17
pg_major="$(pg_lsclusters -h | awk 'NR==1{print $1}')"
[ "$pg_major" = "17" ] || die "expected PostgreSQL 17 from apt.postgresql.org, found '${pg_major:-none}'"

step "app: Caddy (official apt repo, key fetched as data, not run)"
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -q && apt-get install -y -q caddy
fi
caddy version

step "app: Node ${NODE_VERSION} from nodejs.org (pinned sha256 + release-key signature)"
have_node=""
if [ -x /usr/local/bin/node ]; then have_node="$(/usr/local/bin/node --version)"; fi
# A tree left by an older run with the tarball's uids (before --no-same-owner)
# is reinstalled, verified, rather than trusted: whoever owns the binary owns
# what the app runs.
if [ -n "$have_node" ] && [ -n "$(find "/opt/node-v${NODE_VERSION}" -xdev ! -uid 0 -print -quit 2>/dev/null)" ]; then
  echo "Node tree is not root-owned; reinstalling"; have_node=""
fi
if [ "$have_node" != "v$NODE_VERSION" ]; then
  case "$(uname -m)" in
    x86_64)  arch="x64";   want="$NODE_SHA256_X64" ;;
    aarch64) arch="arm64"; want="$NODE_SHA256_ARM64" ;;
    *) die "unsupported arch $(uname -m)" ;;
  esac
  name="node-v${NODE_VERSION}-linux-${arch}.tar.xz"
  tmp="$(mktemp -d)"
  curl -fsSL -o "$tmp/$name" "https://nodejs.org/dist/v${NODE_VERSION}/${name}"
  curl -fsSL -o "$tmp/SHASUMS256.txt.asc" "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt.asc"
  # Authenticity: the checksum list must be signed by a Node release key whose
  # primary fingerprint is pinned in git (infra/node/). The text is read from
  # the VERIFIED output, never from the unsigned download.
  mkdir -m 0700 "$tmp/gnupg"
  gpg --homedir "$tmp/gnupg" --batch --quiet --import "$REPO_ROOT/infra/node/release-keys.asc" 2>/dev/null
  gpg --homedir "$tmp/gnupg" --batch --status-fd 1 --output "$tmp/SHASUMS256.verified" --decrypt "$tmp/SHASUMS256.txt.asc" > "$tmp/status" 2>/dev/null || true
  signer="$(awk '$2=="VALIDSIG"{print $12}' "$tmp/status" | head -n 1)"
  [ -n "$signer" ] && grep -qx "$signer" "$REPO_ROOT/infra/node/release-keys.fpr" || die "SHASUMS256.txt.asc is not signed by a pinned Node release key"
  got="$(sha256sum "$tmp/$name" | cut -d' ' -f1)"
  [ "$got" = "$want" ] || die "Node tarball does not match the pinned sha256 (got $got)"
  grep -qx "$want  $name" "$tmp/SHASUMS256.verified" || die "the pinned sha256 is not the one the signed list publishes for $name"
  rm -rf -- "/opt/node-v${NODE_VERSION:?}"
  mkdir -p "/opt/node-v${NODE_VERSION}"
  # --no-same-owner: files must be root-owned, not owned by the uid in the tarball.
  tar -xJf "$tmp/$name" -C "/opt/node-v${NODE_VERSION}" --strip-components=1 --no-same-owner
  rm -rf -- "${tmp:?}"
  for b in node npm npx; do ln -sf "/opt/node-v${NODE_VERSION}/bin/$b" "/usr/local/bin/$b"; done
fi
/usr/local/bin/node --version
# The deploy refuses a Node below website/package.json engines.node (exit 17).

step "app: dedicated unprivileged user and directories"
id "$APP_USER" >/dev/null 2>&1 || useradd --system --home-dir /var/lib/gatetest --no-create-home --shell /usr/sbin/nologin --user-group "$APP_USER"
# The scan-plane accounts (gatetest-scan, gatetest-scanjob): created before any
# rule that names them is validated. Nothing is enabled by creating them.
create_scan_accounts
install -d -m 0755 -o "$APP_USER" -g "$APP_USER" "$APP_DIR"
install -d -m 0750 -o root -g "$APP_USER" /etc/gatetest
install -d -m 0700 -o "$APP_USER" -g "$APP_USER" /var/lib/gatetest /var/lib/gatetest/unit-env
# The estate auditor's report directory (ADR-037). The unit's StateDirectory=gatetest/audit
# creates it too; this makes it exist with the same owner and mode before the first run.
install -d -m 0750 -o "$APP_USER" -g "$APP_USER" /var/lib/gatetest/audit
install -d -m 0751 -o postgres -g postgres /var/backups/gatetest
install -d -m 0700 -o postgres -g postgres /var/lib/gatetest-backup /var/lib/gatetest-backup/.ssh /var/lib/gatetest-backup/.gnupg
if [ ! -s /var/lib/gatetest-backup/.ssh/id_ed25519 ]; then
  runuser -u postgres -- ssh-keygen -q -t ed25519 -N '' -C gatetest-1-backup -f /var/lib/gatetest-backup/.ssh/id_ed25519
fi
echo "Off-box push PUBLIC key (give it to the backup box's bootstrap):"
cat /var/lib/gatetest-backup/.ssh/id_ed25519.pub

step "app: swap sized for the build (next build peaks near 3 GB on 4 GB RAM)"
if ! swapon --show=NAME --noheadings | grep -qx /swapfile; then
  if [ ! -f /swapfile ]; then
    ( umask 077; fallocate -l 4G /swapfile )
    mkswap /swapfile >/dev/null
  fi
  chmod 0600 /swapfile
  swapon /swapfile
fi
grep -qE '^/swapfile[[:space:]]' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab

step "app: code from Gluecron (read-only deploy token, terminal only)"
if [ ! -s "$TOKEN_FILE" ]; then
  printf 'Paste the READ-ONLY Gluecron deploy token, then Enter: ' >&2
  IFS= read -rs token < /dev/tty; echo >&2
  [ -n "$token" ] || die "no token"
  # umask in a subshell ONLY: a bare `umask 077` leaked into the clone on
  # AlecRae's box and made every code file root-only.
  ( umask 077; printf '%s\n' "$token" > "$TOKEN_FILE" )
  unset token
fi
chown root:"$APP_USER" "$TOKEN_FILE"; chmod 0640 "$TOKEN_FILE"
# The one credential helper pull-deploy.sh documents (docs/deploy/PULL-DEPLOY.md):
# the token is read from the file at fetch time, never written into a URL.
HELPER='!f() { test "$1" = get || exit 0; echo username=deploy; printf password=; tr -d "[:space:]" < /etc/gatetest/gluecron-ci-read.token; echo; }; f'
as_app() { runuser -u "$APP_USER" -- env HOME=/var/lib/gatetest GIT_TERMINAL_PROMPT=0 "$@"; }
if [ ! -d "$APP_DIR/.git" ]; then
  as_app git -c "credential.https://gluecron.com.helper=$HELPER" clone "$REPO_URL" "$APP_DIR"
fi
as_app git -C "$APP_DIR" config --replace-all credential.https://gluecron.com.helper "$HELPER"
as_app git -C "$APP_DIR" remote set-url origin "$REPO_URL"
if ! git config --system --get-all safe.directory | grep -qxF "$APP_DIR"; then
  git config --system --add safe.directory "$APP_DIR"
fi

step "app: PostgreSQL 17: unix socket + peer auth, scram, least-privilege role"
install -d -m 0755 -o "$APP_USER" -g "$APP_USER" "$APP_DIR/website"
install -d /etc/postgresql/17/main/conf.d
put infra/postgres/10-gatetest.conf /etc/postgresql/17/main/conf.d/10-gatetest.conf 0644
install -m 0640 -o postgres -g postgres "$REPO_ROOT/infra/postgres/pg_hba.conf" /etc/postgresql/17/main/pg_hba.conf
systemctl restart postgresql
pgsu() { runuser -u postgres -- psql -X -q -v ON_ERROR_STOP=1 "$@"; }
if ! pgsu -tAc "SELECT 1 FROM pg_roles WHERE rolname='${DB_ROLE}'" | grep -q 1; then
  pgsu -c "CREATE ROLE ${DB_ROLE} LOGIN"
fi
# The app role is an ordinary role that owns only its own database: no
# superuser, no createdb/createrole, no replication, no RLS bypass, no password.
pgsu -c "ALTER ROLE ${DB_ROLE} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS"
# GT-F.121: a session left idle inside a transaction pins the xmin horizon and
# stalls vacuum under the Postgres queue. Sixty seconds ends it; the scan role
# (infra/postgres/gatetest-scan-role.sql) already carries its own 30 s.
pgsu -c "ALTER ROLE ${DB_ROLE} SET idle_in_transaction_session_timeout = '60s'"
pgsu -tAc "SELECT 1 FROM pg_database WHERE datname='${DB_NAME}'" | grep -q 1 \
  || runuser -u postgres -- createdb -O "$DB_ROLE" "$DB_NAME"
pgsu -c "REVOKE ALL ON DATABASE ${DB_NAME} FROM PUBLIC"
pgsu -d "$DB_NAME" -c "REVOKE ALL ON SCHEMA public FROM PUBLIC"
# GT-S.20: opt-in least-privilege split roles (gatetest_migrator + gatetest_app).
# Default off until coordinated pg_hba.conf + DATABASE_URL cutover so DB_ROLE stays functional.
if [ "${GATETEST_PG_SPLIT_ROLES:-0}" = "1" ]; then
  pgsu -d "$DB_NAME" -f - < "$REPO_ROOT/website/migrations/roles/pg-app-roles.sql"
fi
touch "$ENV_FILE"; chown "$APP_USER:$APP_USER" "$ENV_FILE"; chmod 600 "$ENV_FILE"
# BEGIN database-url (tests/new-box-database-url.test.js runs this block)
# The host must be named: Node's URL parser throws ERR_INVALID_URL on an empty
# host with credentials (postgresql://role@/db), and db-driver.js then refuses
# the URL. "localhost" plus ?host=<socket dir> makes pg-connection-string use
# the unix socket (peer auth) while the URL still parses.
if ! grep -qE '^[[:space:]]*DATABASE_URL=' "$ENV_FILE"; then
  # No password exists: peer authentication over the socket is the credential.
  printf 'DATABASE_URL=postgresql://%s@localhost/%s?host=%%2Fvar%%2Frun%%2Fpostgresql\n' "$DB_ROLE" "$DB_NAME" >> "$ENV_FILE"
else
  # Re-run on a box written by the old bootstrap: rewrite exactly that empty-host
  # line in place; any other DATABASE_URL is left untouched.
  sed -i.bak "s#^DATABASE_URL=postgresql://${DB_ROLE}@/${DB_NAME}?host=%2Fvar%2Frun%2Fpostgresql\$#DATABASE_URL=postgresql://${DB_ROLE}@localhost/${DB_NAME}?host=%2Fvar%2Frun%2Fpostgresql#" "$ENV_FILE" && rm -f "$ENV_FILE.bak"
fi
# END database-url
# No Redis: nothing in the app speaks to one (queue and locks are Postgres).

step "app: units, drop-ins, polkit rule, Caddy config, timers"
SD=/etc/systemd/system
# Hardening and own-box drop-ins first, so any unit the installers start below
# is already sandboxed: infra/systemd/<unit>.service.d-<NN>-<name>.conf
# becomes /etc/systemd/system/<unit>.service.d/<NN>-<name>.conf.
shopt -s nullglob
for f in "$REPO_ROOT"/infra/systemd/*.service.d-*.conf; do
  b="$(basename "$f")"; unit="${b%%.service.d-*}"; conf="${b#*.service.d-}"
  put "infra/systemd/$b" "$SD/$unit.service.d/$conf" 0644
done
# Any infra/systemd/gatetest-*.service|timer present is installed (the web unit,
# the backup and drill units, and whatever a later change adds, e.g. a scanner
# unit). Only the ones named below are enabled here.
for f in "$REPO_ROOT"/infra/systemd/gatetest-*.service "$REPO_ROOT"/infra/systemd/gatetest-*.timer; do
  put "infra/systemd/$(basename "$f")" "$SD/$(basename "$f")" 0644
done
# The estate auditor (ADR-037): its units live beside its code, scripts/audit/systemd/.
put scripts/audit/systemd/gatetest-audit.service "$SD/gatetest-audit.service" 0644
put scripts/audit/systemd/gatetest-audit.timer "$SD/gatetest-audit.timer" 0644
# Firewall rules (scanner isolation, ADR-010): each infra/nftables/*.nft keeps its
# OWN table (never ufw's chains), is validated, then loaded now and at every boot
# by gatetest-nftables.service. The accounts they name were created above.
install_nft_rules
shopt -u nullglob
put infra/polkit/50-gatetest-restart-web.rules /etc/polkit-1/rules.d/50-gatetest-restart-web.rules 0644
install -m 0755 "$APP_DIR/scripts/gatetest-db-backup.sh" /usr/local/sbin/gatetest-db-backup.sh
install -m 0755 "$APP_DIR/scripts/new-box/db-fingerprint.sh" /usr/local/sbin/gatetest-db-fingerprint.sh
install -m 0755 "$APP_DIR/scripts/new-box/offbox-enroll.sh" /usr/local/sbin/gatetest-offbox-enroll
# The existing installers own the shared units (ticks, pull-deploy, secrets-apply).
serving_state_save   # before any installer touches caddy or the timers (lib-serving.sh)
GATETEST_APP_DIR="$APP_DIR" bash "$APP_DIR/scripts/deploy/install-pull-deploy.sh"
GATETEST_APP_DIR="$APP_DIR" bash "$APP_DIR/scripts/deploy/install-secrets.sh"
for u in tick watches estate-sweep self-scan patch-floors retention; do
  cp "$APP_DIR/scripts/deploy/systemd/gatetest-$u.service" "$APP_DIR/scripts/deploy/systemd/gatetest-$u.timer" "$SD/"
done
# The queue drain (GT-F.120) is a long-lived service, not a timer: installed here,
# started with the tick timers once the app is serving (never before: it would
# only log connection errors), and the tick timer stays as its sweeper.
cp "$APP_DIR/scripts/deploy/systemd/gatetest-queue-drain.service" "$SD/"
# install-secrets.sh owns the vault directory by the web unit's User=; this
# keeps it gatetest-owned and 0700 regardless.
chown "$APP_USER:$APP_USER" /var/lib/gatetest/unit-env; chmod 0700 /var/lib/gatetest/unit-env
install -d /etc/systemd/system/caddy.service.d
printf '[Service]\nEnvironment=ACME_EMAIL=%s\nEnvironment=SITE_HOST=%s\n' "$ACME_EMAIL" "$SITE_HOST" > /etc/systemd/system/caddy.service.d/10-gatetest.conf
install -m 0644 "$APP_DIR/infra/caddy/Caddyfile" /etc/caddy/Caddyfile
# Legacy hosts: generated from their one definition, never typed here. The
# app answers them with a path-preserving permanent redirect.
install -d -m 0755 /etc/caddy/legacy-sites
legacy_addrs="$(/usr/local/bin/node -e 'const h=require(process.argv[1]).LEGACY_SITE_HOSTS;process.stdout.write(h.flatMap((x)=>[x,"www."+x]).join(", "))' "$APP_DIR/website/app/lib/legacy-site-hosts.js")"
legacy_mcp="$(/usr/local/bin/node -e 'process.stdout.write(require(process.argv[1]).LEGACY_MCP_HOSTS.join(", "))' "$APP_DIR/website/app/lib/legacy-site-hosts.js")"
if [ -n "$legacy_addrs" ]; then
  printf '# Generated by scripts/new-box/bootstrap.sh from website/app/lib/legacy-site-hosts.js.\n%s {\n\timport gatetest_app\n}\n' "$legacy_addrs" > /etc/caddy/legacy-sites/legacy.caddy
  # Former hosted-MCP hosts: the app serves the same endpoint at /api/mcp.
  # A path mapping, not a redirect (MCP clients do not follow one on POST).
  [ -z "$legacy_mcp" ] || printf '%s {\n\trewrite /mcp /api/mcp\n\trewrite /healthz /api/health\n\timport gatetest_app\n}\n' "$legacy_mcp" >> /etc/caddy/legacy-sites/legacy.caddy
else
  rm -f /etc/caddy/legacy-sites/legacy.caddy
fi
systemctl daemon-reload
ACME_EMAIL="$ACME_EMAIL" SITE_HOST="$SITE_HOST" caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null
# First install: Caddy stays stopped until DNS points here. Re-run on a serving
# box: restarted onto the validated config, never left stopped (lib-serving.sh, ADR-009 section 7).
serving_state_settle
systemctl enable caddy gatetest-web >/dev/null
if [ "$nft_files" -gt 0 ]; then
  printf '# Managed by bootstrap.sh: every table here is GateTest\x27s own; ufw keeps its chains.\ninclude "/etc/gatetest/nftables.d/*.nft"\n' > /etc/gatetest/nftables.conf
  chmod 0644 /etc/gatetest/nftables.conf
  systemctl enable gatetest-nftables.service >/dev/null
  systemctl restart gatetest-nftables.service
fi
systemctl enable --now gatetest-db-backup.timer gatetest-db-verify.timer gatetest-audit.timer gatetest-retention.timer >/dev/null
# The tick timers and the pull-deploy timer start only after the app is
# serving (ADR-009 stage 3); install-pull-deploy.sh enabled the deploy timer, so
# put it back to what it was before this run (off on a first install, on if it was).
serving_state_settle_timers
# A box that was already serving (its deploy timer was on) gets the nightly sweep and the patch-floors
# timer enabled here, idempotently; a first install leaves every tick timer off until the app serves.
# Existing boxes without a re-bootstrap: sudo bash scripts/audit/enable-timers.sh
# Ownership first: a refusal here must not leave the checkout root-owned or skip the preflight below.
chown -R "$APP_USER:$APP_USER" "$APP_DIR"
if [ "${SERVING_DEPLOY_TIMER_ENABLED:-0}" = 1 ]; then
  GATETEST_APP_DIR="$APP_DIR" bash "$APP_DIR/scripts/audit/enable-timers.sh" \
    || echo "[bootstrap] WARNING: the audit, estate-sweep and patch-floors timers were NOT all enabled (exit $?); fix the cause above, then: sudo bash $APP_DIR/scripts/audit/enable-timers.sh" >&2
fi

step "app: preflight"
if bash "$APP_DIR/scripts/new-box/env-preflight.sh" "$ENV_FILE"; then
  echo
  echo "Ready for ADR-009 stage 3 (data migration and verification)."
else
  echo
  echo "Bootstrap done. The env file still needs the names listed above, typed on this box (ADR-009 stage 2)."
  echo "Do NOT start gatetest-web, the tick timers or the pull-deploy timer yet."
fi
echo "Then prove the host: bash $APP_DIR/scripts/new-box/verify-host.sh --profile app"
