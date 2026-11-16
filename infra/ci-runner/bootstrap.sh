#!/usr/bin/env bash
# Turn a FRESH Ubuntu 24.04 box into `gatetest-ci-1`, GateTest's own Gluecron CI
# runner. ADR-013 (docs/plans/ADR-013-own-ci-runner.md) is the design; it explains
# why this is a box of its own and never gatetest-1: CI executes untrusted
# pull-request code, so this host holds no production credential of any kind.
#
# Run as root, from a checkout or an extracted `git archive` of this repo:
#   SITE_HOST=<runner hostname> ACME_EMAIL=<ops address> GLUECRON_APP_IP=<Gluecron app IPv4> \
#     bash infra/ci-runner/bootstrap.sh
# Optional: RUNNER_NAME (default gatetest-ci-1), RUNNER_LABELS (default linux,x64,gatetest-ci),
# RUNNER_MAX_STEPS (default 1: one job at a time, all cores), SSH_EXTRA_USERS="name ...".
#
# It installs exactly what .gluecron/workflows/ci.yml needs (Node, git, the
# PostgreSQL 16 server binaries for GATETEST_REQUIRE_PG, the system libraries
# Playwright's Chromium loads) plus the Gluecron runner agent, pinned to a commit.
# It pulls only from Ubuntu's apt mirrors, Caddy's apt repo, nodejs.org (pinned
# sha256 plus release-key signature), the npm registry (the pinned Bun binary,
# checked against a pinned integrity hash) and Gluecron (the agent source, pinned
# to a commit). Never `curl | bash`. It types no secret, holds no GateTest
# credential, touches no DNS, and starts the runner only when a registration
# token has been placed (infra/ci-runner/gatetest-ci-set-token, typed on the box).
# Re-runnable: every step checks before it changes anything.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# shellcheck source=scripts/new-box/lib-harden.sh
. "$REPO_ROOT/scripts/new-box/lib-harden.sh"

SITE_HOST="${SITE_HOST:?set SITE_HOST (the public hostname Gluecron will dial; its DNS record is made by the box owner)}"
ACME_EMAIL="${ACME_EMAIL:?set ACME_EMAIL (the address the ACME CA sends certificate expiry notices to)}"
GLUECRON_APP_IP="${GLUECRON_APP_IP:?set GLUECRON_APP_IP (the Gluecron app address; port 443 is opened to it alone)}"
RUNNER_NAME="${RUNNER_NAME:-gatetest-ci-1}"
RUNNER_LABELS="${RUNNER_LABELS:-linux,x64,gatetest-ci}"
RUNNER_MAX_STEPS="${RUNNER_MAX_STEPS:-1}"

CI_USER="gatetest-ci"
CI_HOME="/var/lib/gatetest-ci"
CONF_DIR="/etc/gatetest-ci"
TOKEN_FILE="$CONF_DIR/registration.token"
AGENT_DIR="/opt/gluecron-runner"
# The Gluecron runner agent is imported by commit, never by branch. Re-read the
# agent's own Dockerfile.runner and docs/ops/RUNNER-POOL.md when bumping.
AGENT_REPO_URL="${GLUECRON_RUNNER_REPO_URL:-https://gluecron.com/ccantynz/Gluecron.com.git}"
AGENT_SHA="8f02ec1d9a57b6e8dd15a48733a8cfed1d609a24"
# Same Node pin as scripts/new-box/bootstrap.sh (tests/ci-runner-bootstrap.test.js
# fails if the two drift). From https://nodejs.org/dist/v22.23.5/SHASUMS256.txt.
NODE_VERSION="22.23.5"
NODE_SHA256_X64="cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8"
NODE_SHA256_ARM64="2babb9eb5264860d540849f4b064a6fbdebcdc323657d9d382ce23d313fd5e09"
# Bun runs the agent (Gluecron's Dockerfile.runner runs it on oven/bun:1.3). The
# binary is the npm package @oven/bun-linux-<arch>, integrity from `npm view` on 2026-11-06.
BUN_VERSION="1.3.9"
BUN_INTEGRITY_X64="sha512-oQyAW3+ugulvXTZ+XYeUMmNPR94sJeMokfHQoKwPvVwhVkgRuMhcLGV2ZesHCADVu30Oz2MFXbgdC8x4/o9dRg=="
BUN_INTEGRITY_ARM64="sha512-VaNQTu0Up4gnwZLQ6/Hmho6jAlLxTQ1PwxEth8EsXHf82FOXXPV5OCQ6KC9mmmocjKlmWFaIGebThrOy8DUo4g=="

[ "$(id -u)" -eq 0 ] || die "run as root"
. /etc/os-release
[ "${ID:-}" = "ubuntu" ] && [ "${VERSION_ID:-}" = "24.04" ] || die "expected Ubuntu 24.04, found ${PRETTY_NAME:-unknown}"
[[ "$GLUECRON_APP_IP" =~ ^([0-9]{1,3}\.){3}[0-9]{1,3}$ ]] || die "GLUECRON_APP_IP must be an IPv4 address"
[[ "$SITE_HOST" =~ ^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$ ]] || die "SITE_HOST must be a lower-case hostname"
[[ "$RUNNER_MAX_STEPS" =~ ^[1-9]$ ]] || die "RUNNER_MAX_STEPS must be a digit from 1 to 9"
[[ "$RUNNER_NAME" =~ ^[a-z0-9][a-z0-9-]*$ ]] || die "RUNNER_NAME must be lower-case letters, digits and dashes"
[[ "$RUNNER_LABELS" =~ ^[a-z0-9][a-z0-9.,_:-]*$ ]] || die "RUNNER_LABELS must be a comma-separated list of label names"

harden_all 22/tcp 80/tcp
step "firewall: 443 opens to the Gluecron app address only"
ufw allow from "$GLUECRON_APP_IP" to any port 443 proto tcp >/dev/null
ufw status verbose | sed -n '1,14p'

step "packages (apt): the toolchain ci.yml needs, matching Gluecron's runner image"
# Jobs initdb their own throwaway cluster from the server binaries
# (tests/helpers/pg-local.js): no system cluster is created, none is left running.
install -d /etc/postgresql-common/createcluster.d
printf 'create_main_cluster = false\n' > /etc/postgresql-common/createcluster.d/gatetest-ci-no-main-cluster.conf
apt-get install -y -q git curl wget ca-certificates gnupg xz-utils jq unzip zip make build-essential \
  python3 python3-pip python3-venv openssh-client bind9-dnsutils php-cli age rsync nftables \
  debian-keyring debian-archive-keyring apt-transport-https \
  postgresql-16 postgresql-client-16 \
  libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcups2t64 libglib2.0-0t64 \
  libcairo2 libdbus-1-3 libdrm2 libgbm1 libnspr4 libnss3 libpango-1.0-0 libx11-6 libxcb1 \
  libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 libfontconfig1 \
  libfreetype6 fonts-liberation
# The package starts a service for the default cluster only; with no cluster there is
# nothing to run, and the unit stays off so the box has no PostgreSQL listener.
systemctl disable --now postgresql >/dev/null 2>&1 || echo "note: postgresql.service was not active" >&2
[ -x /usr/lib/postgresql/16/bin/postgres ] || die "PostgreSQL 16 server binaries are missing (GATETEST_REQUIRE_PG would fail the gate)"
[ -x /usr/lib/postgresql/16/bin/initdb ] || die "initdb is missing"

step "Caddy (official apt repo, key fetched as data, not run)"
if ! command -v caddy >/dev/null; then
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -q && apt-get install -y -q caddy
fi
caddy version

step "Node ${NODE_VERSION} from nodejs.org (pinned sha256 + release-key signature)"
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
  curl -fsSL -o "$tmp/SHASUMS256.txt.asc" "https://nodejs.org/dist/v${NODE_VERSION}/SHASUMS256.txt.asc"
  # The checksum list must be signed by a release key whose primary fingerprint is
  # pinned in git (infra/node/); the text is read from the VERIFIED output.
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
  # --no-same-owner: files must be root-owned, never owned by a uid from the tarball.
  tar -xJf "$tmp/$name" -C "/opt/node-v${NODE_VERSION}" --strip-components=1 --no-same-owner
  rm -rf -- "${tmp:?}"
  for b in node npm npx; do ln -sf "/opt/node-v${NODE_VERSION}/bin/$b" "/usr/local/bin/$b"; done
fi
/usr/local/bin/node --version

step "Bun ${BUN_VERSION} (the runner agent's runtime): npm tarball, pinned integrity hash"
have_bun=""
if [ -x /usr/local/bin/bun ]; then have_bun="$(/usr/local/bin/bun --version)"; fi
if [ "$have_bun" != "$BUN_VERSION" ]; then
  case "$(uname -m)" in
    x86_64)  pkg="bun-linux-x64";     want="$BUN_INTEGRITY_X64" ;;
    aarch64) pkg="bun-linux-aarch64"; want="$BUN_INTEGRITY_ARM64" ;;
    *) die "unsupported arch $(uname -m)" ;;
  esac
  tmp="$(mktemp -d)"
  curl -fsSL -o "$tmp/bun.tgz" "https://registry.npmjs.org/@oven/${pkg}/-/${pkg}-${BUN_VERSION}.tgz"
  got="sha512-$(openssl dgst -sha512 -binary "$tmp/bun.tgz" | base64 -w0)"
  [ "$got" = "$want" ] || die "Bun tarball does not match the pinned integrity hash (got $got)"
  tar -xzf "$tmp/bun.tgz" -C "$tmp" --no-same-owner
  install -m 0755 -o root -g root "$tmp/package/bin/bun" /usr/local/bin/bun
  rm -rf -- "${tmp:?}"
fi
[ "$(/usr/local/bin/bun --version)" = "$BUN_VERSION" ] || die "bun --version is not ${BUN_VERSION}"

step "the unprivileged runner user and its directories"
id "$CI_USER" >/dev/null 2>&1 || useradd --system --home-dir "$CI_HOME" --no-create-home --shell /usr/sbin/nologin --user-group "$CI_USER"
install -d -m 0750 -o "$CI_USER" -g "$CI_USER" "$CI_HOME"
install -d -m 0700 -o "$CI_USER" -g "$CI_USER" "$CI_HOME/home" "$CI_HOME/work" "$CI_HOME/state"
install -d -m 0755 -o root -g root "$CONF_DIR"
# The token file exists (empty, root-only) so the unit's LoadCredential always has a
# file to read; gatetest-ci-set-token fills it from the keyboard.
[ -e "$TOKEN_FILE" ] || install -m 0600 -o root -g root /dev/null "$TOKEN_FILE"
chmod 0600 "$TOKEN_FILE"

step "the Gluecron runner agent, pinned to commit ${AGENT_SHA:0:12}"
if [ ! -d "$AGENT_DIR/.git" ]; then
  git clone --quiet "$AGENT_REPO_URL" "$AGENT_DIR"
fi
git -C "$AGENT_DIR" fetch --quiet origin "$AGENT_SHA" 2>/dev/null || git -C "$AGENT_DIR" fetch --quiet origin
git -C "$AGENT_DIR" checkout --quiet --detach "$AGENT_SHA"
[ "$(git -C "$AGENT_DIR" rev-parse HEAD)" = "$AGENT_SHA" ] || die "the agent checkout is not at the pinned commit"
# Root owns the agent: the runner user (and so a job) cannot rewrite the code that
# supervises it. The agent imports only Node built-ins, so nothing is installed.
chown -R root:root "$AGENT_DIR"
chmod -R go-w "$AGENT_DIR"

step "runner configuration, units, egress wall and front door"
printf 'RUNNER_PUBLIC_URL=https://%s\nRUNNER_NAME=%s\nRUNNER_LABELS=%s\nRUNNER_MAX_STEPS=%s\n' \
  "$SITE_HOST" "$RUNNER_NAME" "$RUNNER_LABELS" "$RUNNER_MAX_STEPS" > "$CONF_DIR/runner.env"
chmod 0644 "$CONF_DIR/runner.env"
install -d -m 0755 /usr/local/libexec
put infra/ci-runner/gatetest-ci-runner-start /usr/local/libexec/gatetest-ci-runner-start 0755
put infra/ci-runner/gatetest-ci-forget-token /usr/local/libexec/gatetest-ci-forget-token 0755
put infra/ci-runner/gatetest-ci-set-token /usr/local/sbin/gatetest-ci-set-token 0755
put infra/ci-runner/gatetest-ci-runner.service /etc/systemd/system/gatetest-ci-runner.service 0644
put infra/ci-runner/gatetest-ci-nftables.service /etc/systemd/system/gatetest-ci-nftables.service 0644
# The nft file names the user "gatetest-ci", so it is validated after the user exists.
nft -c -f "$REPO_ROOT/infra/ci-runner/gatetest-ci-egress.nft" || die "gatetest-ci-egress.nft is not valid nftables"
put infra/ci-runner/gatetest-ci-egress.nft "$CONF_DIR/nftables.conf" 0644
put infra/ci-runner/Caddyfile /etc/caddy/Caddyfile 0644
install -d /etc/systemd/system/caddy.service.d
printf '[Service]\nEnvironment=ACME_EMAIL=%s\nEnvironment=CI_HOST=%s\n' "$ACME_EMAIL" "$SITE_HOST" > /etc/systemd/system/caddy.service.d/10-gatetest-ci.conf
ACME_EMAIL="$ACME_EMAIL" CI_HOST="$SITE_HOST" caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null
systemctl daemon-reload
systemctl enable --now gatetest-ci-nftables.service >/dev/null
systemctl enable caddy gatetest-ci-runner.service >/dev/null
# Caddy asks Let's Encrypt for a certificate as soon as it starts, which works only
# once DNS for SITE_HOST points here (a record Craig owns): start it then, not before.
# (Vultr puts the public address on the interface, so the box can see it without asking a third party.)
dns_ip="$(getent ahostsv4 "$SITE_HOST" | awk 'NR==1{print $1}')"
if [ -n "$dns_ip" ] && ip -4 -o addr show | awk '{print $4}' | cut -d/ -f1 | grep -qxF "$dns_ip"; then
  systemctl restart caddy
else
  echo "DNS for $SITE_HOST does not point at this box yet: Caddy stays stopped. After the record exists: systemctl restart caddy" >&2
fi

step "self-check: the facts the 'Runner facts' step of ci.yml will read"
echo "node=$(node --version) npm=$(npm --version) bun=$(bun --version) git=$(git --version | awk '{print $3}')"
echo "postgres=$(/usr/lib/postgresql/16/bin/postgres --version | awk '{print $3}') jq=$(jq --version) php=$(php -r 'echo PHP_VERSION;')"
for lib in libnss3.so libgbm.so.1 libasound.so.2 libxkbcommon.so.0; do
  ldconfig -p | grep -q "$lib" || die "Chromium needs $lib and it is not installed"
done
echo "chromium system libraries present; nproc=$(nproc); $(grep MemTotal /proc/meminfo)"

step "token and start"
if [ -s "$TOKEN_FILE" ] || [ -s "$CI_HOME/state/registration.json" ]; then
  systemctl restart gatetest-ci-runner.service
  echo "Runner started. Watch: journalctl -u gatetest-ci-runner -f   (look for: registered as runner)"
else
  echo "No registration token yet, so the runner is NOT started."
  echo "Mint a one-time token in Gluecron, then on THIS box, in a terminal: sudo gatetest-ci-set-token"
  echo "(the token is typed here, never sent through chat or placed in a file by hand)."
fi
