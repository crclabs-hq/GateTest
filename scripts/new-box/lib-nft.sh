#!/usr/bin/env bash
# Firewall-rule helpers shared by bootstrap.sh and the Docker proof
# (scripts/ops/bootstrap-docker-proof.sh), so the proof runs the SAME code a box
# runs. Sourced; defines functions only. Needs REPO_ROOT and put/die from
# lib-harden.sh.

# The accounts the scan plane's units and rules name (ADR-010). ONE definition:
# infra/sysusers.d/gatetest-scan.conf. systemd-sysusers creates them as system
# accounts with no login shell and a locked password, and is idempotent. Creating
# them enables nothing: the scan units stay disabled and the flag stays off; an
# nftables rule keyed on their uids only ever matches packets those users send.
create_scan_accounts() {
  local f
  for f in "$REPO_ROOT"/infra/sysusers.d/*.conf; do
    put "infra/sysusers.d/$(basename "$f")" "/etc/sysusers.d/$(basename "$f")" 0644
    systemd-sysusers "/etc/sysusers.d/$(basename "$f")"
  done
}

# Validate every infra/nftables/*.nft with nft's own parser (which resolves
# `meta skuid "name"` against the passwd database, hence the accounts must exist
# first), install it, and set nft_files to how many there are.
install_nft_rules() {
  local f
  nft_files=0
  for f in "$REPO_ROOT"/infra/nftables/*.nft; do
    [ -e "$f" ] || continue
    nft -c -f "$f" || die "$(basename "$f") is not valid nftables (a user or object it names may not exist yet)"
    put "infra/nftables/$(basename "$f")" "/etc/gatetest/nftables.d/$(basename "$f")" 0644
    nft_files=$((nft_files + 1))
  done
}
