#!/usr/bin/env bash
# The ONLY thing the `gatetest-backup` SSH key can run on the backup box
# (ADR-009 "Host hardening", backup role). authorized_keys pins it:
#   restrict,command="/usr/local/sbin/gatetest-backup-receive" ssh-ed25519 AAAA...
# so the client's requested command arrives in SSH_ORIGINAL_COMMAND and is
# matched against a closed grammar. Two verbs exist, and neither deletes,
# overwrites, lists or reads a dump:
#   put NAME      read ciphertext from stdin into the inbox, write-once
#   sha256 NAME   print the sha256 of NAME once the root-owned sealer has
#                 moved it into the immutable vault; print nothing before that
# NAME must be gatetest-<UTC stamp>.dump.gz.gpg. Run by sshd as the unprivileged
# user; it prints no secret and no address.
set -euo pipefail
umask 077

BASE="${GATETEST_BACKUP_BASE:-/var/lib/gatetest-backup}"
INBOX="$BASE/inbox"
VAULT="$BASE/vault"
MAX_BYTES="${GATETEST_BACKUP_MAX_BYTES:-5368709120}"
# Refuse new uploads once the disk is this full, so a compromised sender cannot
# fill it: the clear error below travels back to the sender, which records it.
MAX_DISK_PCT="${GATETEST_BACKUP_MAX_DISK_PCT:-80}"

deny() { echo "gatetest-backup-receive: $1" >&2; exit 2; }

cmd="${SSH_ORIGINAL_COMMAND:-}"
[[ "$cmd" =~ ^(put|sha256)\ (gatetest-[0-9]{8}T[0-9]{6}Z\.dump\.gz\.gpg)$ ]] || deny "refused: only 'put NAME' and 'sha256 NAME' are allowed"
verb="${BASH_REMATCH[1]}"
name="${BASH_REMATCH[2]}"

case "$verb" in
  put)
    [[ ! -e "$VAULT/$name" && ! -e "$INBOX/$name" ]] || deny "refused: $name already exists (write-once)"
    used="$(df --output=pcent "$BASE" | tail -n 1 | tr -d ' %')"
    [[ "$used" =~ ^[0-9]+$ && "$used" -lt "$MAX_DISK_PCT" ]] || deny "refused: backup box disk is ${used:-unknown}% full (limit ${MAX_DISK_PCT}%); free space on the backup box"
    avail="$(df --output=avail -B1 "$BASE" | tail -n 1 | tr -d ' ')"
    [[ "$avail" =~ ^[0-9]+$ && "$avail" -gt "$MAX_BYTES" ]] || deny "refused: not enough free space"
    tmp="$INBOX/.part-$name.$$"
    trap 'rm -f -- "${tmp:?}"' EXIT
    # Bounded: one byte past the cap is read so an oversize upload is detected.
    head -c $((MAX_BYTES + 1)) > "$tmp"
    size="$(wc -c < "$tmp" | tr -d ' ')"
    [[ "$size" -gt 0 && "$size" -le "$MAX_BYTES" ]] || deny "refused: empty or oversize upload"
    # ln fails if the name exists: the write-once step, atomic.
    ln "$tmp" "$INBOX/$name" || deny "refused: $name already exists (write-once)"
    echo "received $name ($size bytes); sealed into the vault shortly"
    ;;
  sha256)
    [[ -f "$VAULT/$name" && ! -L "$VAULT/$name" ]] || exit 3
    sha256sum < "$VAULT/$name" | cut -d' ' -f1
    ;;
esac
