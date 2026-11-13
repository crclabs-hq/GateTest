#!/usr/bin/env bash
# Runs scripts/new-box/bootstrap.sh for real in ubuntu:24.04 (Docker).
#
#   bootstrap-docker-proof.sh --nft    only the firewall-rule step, with the accounts
#                                      made by the same code bootstrap uses: catches
#                                      a ruleset that names something not created yet
#   bootstrap-docker-proof.sh --full   the WHOLE app bootstrap with systemd as PID 1,
#                                      then verify-host.sh --profile app
#
# --full clones from a local copy of the working tree (GATETEST_REPO_URL) instead
# of Gluecron and pre-places a dummy read token; everything else (apt, Caddy repo,
# nodejs.org, Postgres) really runs. The container shares the Docker VM's kernel,
# so kernel-level steps that the VM refuses (see the output) are reported, not
# hidden. Exit 2 = NOT CHECKED (no Docker); exit 1 = a step failed.
set -euo pipefail
MODE="${1:---full}"
case "$MODE" in --nft|--full) ;; *) echo "usage: $0 --nft|--full" >&2; exit 2 ;; esac
REPO="$(cd "$(dirname "$0")/../.." && pwd)"
command -v docker >/dev/null && docker info >/dev/null 2>&1 || { echo "NOT CHECKED: docker is not available"; exit 2; }
NAME="gt-bootstrap-proof-$$"
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
[ -n "${GT_KEEP:-}" ] || trap cleanup EXIT

if [ "$MODE" = "--nft" ]; then
  docker run -d --name "$NAME" --cap-add NET_ADMIN ubuntu:24.04 sleep 600 >/dev/null
  docker exec "$NAME" bash -c 'export DEBIAN_FRONTEND=noninteractive; apt-get update -qq >/dev/null && apt-get install -y -qq nftables systemd >/dev/null 2>&1'
  # Controls first, so a pass means something: a rule naming a missing user is
  # refused for THAT reason (not for lack of privilege), and the same rule naming
  # an existing user is accepted.
  docker exec "$NAME" bash -c '
    printf "table inet probe {\n chain c {\n meta skuid \"no-such-gt-user\" accept\n }\n}\n" > /tmp/bad.nft
    printf "table inet probe {\n chain c {\n meta skuid \"root\" accept\n }\n}\n" > /tmp/good.nft
    nft -c -f /tmp/good.nft || { echo "CONTROL FAILED: nft cannot validate at all here"; exit 1; }
    if out="$(nft -c -f /tmp/bad.nft 2>&1)"; then echo "CONTROL FAILED: nft accepted a missing user"; exit 1; fi
    case "$out" in *"User does not exist"*) echo "control ok: nft refuses a missing user (User does not exist) and accepts an existing one" ;; *) echo "CONTROL FAILED: refused for another reason: $out"; exit 1 ;; esac'
  tar -C "$REPO" -cf - infra scripts/new-box | docker exec -i "$NAME" bash -c 'mkdir -p /repo && tar -xf - -C /repo'
  # The bug itself, as control: validating before the accounts exist must fail.
  docker exec "$NAME" bash -c 'cd /repo; REPO_ROOT=/repo; . scripts/new-box/lib-harden.sh; . scripts/new-box/lib-nft.sh; if ( install_nft_rules ) >/dev/null 2>&1; then echo "CONTROL FAILED: rules validated without their users"; exit 1; else echo "control ok: validating before the accounts exist fails, as it did on the box"; fi'
  docker exec "$NAME" bash -c 'set -euo pipefail; cd /repo; REPO_ROOT=/repo; . scripts/new-box/lib-harden.sh; . scripts/new-box/lib-nft.sh; create_scan_accounts; install_nft_rules; echo "validated $nft_files nft file(s)"; ls /etc/gatetest/nftables.d; id gatetest-scan gatetest-scanjob'
  exit 0
fi

# ---- full ---------------------------------------------------------------------
W="$(mktemp -d)"; [ -n "${GT_KEEP:-}" ] || trap 'cleanup; rm -rf "$W"' EXIT
docker run -d --name "$NAME-boot" ubuntu:24.04 sleep 900 >/dev/null
docker exec "$NAME-boot" bash -c 'export DEBIAN_FRONTEND=noninteractive; apt-get update -qq >/dev/null && apt-get install -y -qq systemd systemd-sysv dbus git openssh-client iproute2 sudo >/dev/null 2>&1'
docker commit "$NAME-boot" "$NAME-img" >/dev/null; docker rm -f "$NAME-boot" >/dev/null
[ -n "${GT_KEEP:-}" ] || trap 'cleanup; docker rmi -f "$NAME-img" >/dev/null 2>&1 || true; rm -rf "$W"' EXIT
docker run -d --name "$NAME" --privileged --cgroupns=host -v /sys/fs/cgroup:/sys/fs/cgroup:rw --tmpfs /run --tmpfs /run/lock "$NAME-img" /lib/systemd/systemd >/dev/null
for _ in $(seq 1 40); do docker exec "$NAME" systemctl is-system-running 2>/dev/null | grep -qE "running|degraded" && break; sleep 1; done
# The working tree, as an extracted `git archive`, is both the checkout bootstrap
# runs from and the stand-in for the Gluecron remote.
( cd "$REPO" && git ls-files -z --cached --others --exclude-standard | tar --null -T - -cf - ) | docker exec -i "$NAME" bash -c 'mkdir -p /root/gatetest-src && tar -xf - -C /root/gatetest-src'
docker exec "$NAME" bash -c '
  set -e
  cd /root/gatetest-src && git init -q -b main . && git add -A >/dev/null && git -c user.email=p@example.test -c user.name=proof commit -qm proof
  git clone -q --bare /root/gatetest-src /srv-gatetest.git
  # Container-only limits, shimmed so the rest can be proven (a real ext4 box has neither):
  # the kernel refuses swapon on a file on overlayfs.
  printf "#!/bin/sh\nfor a in \"\$@\"; do [ \"\$a\" = /swapfile ] && exit 0; done\nexec /usr/sbin/swapon \"\$@\"\n" > /usr/local/sbin/swapon && chmod +x /usr/local/sbin/swapon
  git config --system --add safe.directory "*"   # the stand-in remote is root-owned
  mkdir -p /run/sshd && ssh-keygen -A >/dev/null   # a real box has these from its first boot
  mkdir -p /root/.ssh /etc/gatetest && ssh-keygen -q -t ed25519 -N "" -f /root/.ssh/id_ed25519 && cp /root/.ssh/id_ed25519.pub /root/.ssh/authorized_keys
  echo dummy-read-token > /etc/gatetest/gluecron-ci-read.token'
echo "== bootstrap.sh (app role), step by step"
set +e
docker exec -e GATETEST_REPO_URL=file:///srv-gatetest.git -e SITE_HOST=example.test -e ACME_EMAIL=ops@example.test "$NAME" bash -c 'cd /root/gatetest-src && bash scripts/new-box/bootstrap.sh 2>&1' | tee "$W/bootstrap.out" | grep -E '^(>|x )|^Ready|^Bootstrap done|preflight|rror|Invalid|line [0-9]+' | sed 's/\x1b\[[0-9;]*m//g'
RC=${PIPESTATUS[0]}
set -e
echo "== bootstrap exit status: $RC"
[ "$RC" -eq 0 ] || { echo "== last lines of the raw output"; tail -n 25 "$W/bootstrap.out" | sed 's/\x1b\[[0-9;]*m//g'; }
echo "== second run (idempotent)"
docker exec -e GATETEST_REPO_URL=file:///srv-gatetest.git -e SITE_HOST=example.test -e ACME_EMAIL=ops@example.test "$NAME" bash -c 'cd /root/gatetest-src && bash scripts/new-box/bootstrap.sh >/dev/null 2>&1; echo "rerun exit $?"'
echo "== accounts and rules"
docker exec "$NAME" bash -c 'id gatetest-scan gatetest-scanjob; for u in gatetest-scan gatetest-scanjob; do passwd -S $u; done; nft list tables; systemctl is-enabled gatetest-scan-worker.service gatetest-scan-prepare.service 2>&1 | head -3'
echo "== verify-host --profile app"
docker exec "$NAME" bash -c 'bash /opt/gatetest/scripts/new-box/verify-host.sh --profile app 2>&1 | grep -vE "^PASS" | head -40'
[ "$RC" -eq 0 ]
