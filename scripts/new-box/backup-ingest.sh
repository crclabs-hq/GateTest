#!/usr/bin/env bash
# Root-owned sealer and pruner on the backup box (ADR-009 "Host hardening").
# Triggered by gatetest-backup-ingest.path (inbox changed) and .timer (hourly).
#
# Seal: each file the unprivileged receiver left in the inbox is checked to be
# an OpenPGP message encrypted to the configured recipient key (so a plaintext dump
# or junk is rejected), then moved into the vault as root:gatetest-backup 0440
# and made immutable (chattr +i). The receiving user can read a vault file's
# hash but cannot create, rename, delete or modify anything in the vault, and
# a compromised sender has no way to ask for any of that.
#
# Prune: only HERE, so the sender cannot drive it. By name-date, older than
# RETENTION_DAYS, and never below MIN_KEEP newest. A flood of junk cannot evict
# real backups: age, not count, decides, and flooding is bounded by the free-space
# check and the size cap in backup-receive.sh.
set -euo pipefail
umask 077

BASE="${GATETEST_BACKUP_BASE:-/var/lib/gatetest-backup}"
INBOX="$BASE/inbox"; VAULT="$BASE/vault"; REJECTED="$BASE/rejected"
CONF="${GATETEST_BACKUP_CONF:-/etc/gatetest-backup/backup.conf}"
GROUP="${GATETEST_BACKUP_GROUP:-gatetest-backup}"
STALE_HOURS=6
RETENTION_DAYS=35
MIN_KEEP=7
RECIPIENT_FPR=""
[[ ! -r "$CONF" ]] || . "$CONF"
NAME_RE='^gatetest-([0-9]{8})T[0-9]{6}Z\.dump\.gz\.gpg$'

log() { logger -t gatetest-backup-ingest -p "${2:-daemon.info}" -- "$1"; echo "$1"; }

exec 9> "$BASE/.ingest.lock"
flock -w 600 9

# The recipient PUBLIC key is required: without it nothing can be told from
# junk, so nothing is sealed. Dumps are encrypted to an encryption SUBKEY, so
# the accepted key ids are every (sub)key of that public key.
RECIPIENT_PUB="${RECIPIENT_PUB:-/etc/gatetest-backup/recipient.asc}"
gnupg="$(mktemp -d)"
trap 'rm -rf -- "${gnupg:?}"' EXIT
if [[ ! -r "$RECIPIENT_PUB" ]] || ! gpg --homedir "$gnupg" --batch --quiet --import "$RECIPIENT_PUB" 2>/dev/null; then
  log "no readable recipient public key at $RECIPIENT_PUB: nothing sealed (not checked)" daemon.err
  exit 1
fi
primary="$(gpg --homedir "$gnupg" --batch --with-colons --list-keys 2>/dev/null | awk -F: '$1=="fpr"{print $10; exit}')"
if [[ "$primary" != "$(printf '%s' "$RECIPIENT_FPR" | tr 'a-f' 'A-F')" ]]; then
  log "the recipient key does not match RECIPIENT_FPR in $CONF: nothing sealed" daemon.err
  exit 1
fi
mapfile -t keyids < <(gpg --homedir "$gnupg" --batch --with-colons --list-keys 2>/dev/null | awk -F: '$1=="fpr"{print toupper(substr($10, length($10) - 15))}')

seal_one() {
  local f="$1" name packets
  name="$(basename "$f")"
  if [[ ! "$name" =~ $NAME_RE || ! -f "$f" || -L "$f" ]]; then
    mv -n -- "$f" "$REJECTED/bad-$(date +%s)-$$" 2>/dev/null || rm -f -- "${f:?}"
    return
  fi
  if [[ -e "$VAULT/$name" ]]; then rm -f -- "${f:?}"; return; fi
  # gpg exits non-zero here (no secret key to decrypt with) while still listing
  # the packets: the listing, not the exit status, is what is judged.
  if ! packets="$(gpg --homedir "$gnupg" --batch --no-tty --list-packets "$f" 2>&1)"; then log "inspecting $name (gpg cannot decrypt, as expected on this box)"; fi
  # A truncated upload still starts like a message but its packets do not end
  # cleanly; it would pass the recipient check and occupy the name for 35 days.
  if grep -qiE 'premature eof|invalid packet|unexpected end|read error|bad packet' <<<"$packets"; then
    mv -- "$f" "$REJECTED/$name" && log "rejected $name: truncated or damaged OpenPGP data" daemon.warning
    return
  fi
  local ok=0 k
  for k in "${keyids[@]}"; do grep -qi "keyid ${k}" <<<"$packets" && ok=1; done
  if ! grep -q 'pubkey enc packet' <<<"$packets" || [[ "$ok" != 1 ]] || grep -q 'symkey enc packet' <<<"$packets"; then
    mv -- "$f" "$REJECTED/$name" && log "rejected $name: not encrypted to the configured recipient" daemon.warning
    return
  fi
  chown root:"$GROUP" -- "$f"; chmod 0440 -- "$f"
  mv -n -- "$f" "$VAULT/$name"
  if chattr +i "$VAULT/$name" 2>/dev/null; then log "sealed $name (immutable)"; else log "sealed $name (filesystem refused chattr +i; read-only by mode only)" daemon.warning; fi
}

shopt -s nullglob
for f in "$INBOX"/gatetest-*; do seal_one "$f"; done
# Unsealed entries: an upload that never completed (.part-*) or a named file the
# sealer could not accept within STALE_HOURS cannot squat its name or the disk.
find "$INBOX" -maxdepth 1 -name '.part-*' -mmin +$((STALE_HOURS * 60)) -delete
find "$INBOX" -maxdepth 1 -name 'gatetest-*' -mmin +$((STALE_HOURS * 60)) -delete
find "$REJECTED" -maxdepth 1 -type f -mtime +7 -delete

# Prune.
cutoff="$(date -u -d "-${RETENTION_DAYS} days" +%Y%m%d)"
mapfile -t all < <(find "$VAULT" -maxdepth 1 -type f -name 'gatetest-*.dump.gz.gpg' -printf '%f\n' | sort)
total="${#all[@]}"
for name in "${all[@]}"; do
  [[ "$name" =~ $NAME_RE ]] || continue
  [[ "$total" -gt "$MIN_KEEP" ]] || break
  if [[ "${BASH_REMATCH[1]}" < "$cutoff" ]]; then
    chattr -i "$VAULT/$name" || log "chattr -i refused for $name (filesystem without immutable flag); deleting by mode" daemon.warning
    find "$VAULT" -maxdepth 1 -type f -name "$name" -delete && total=$((total - 1)) && log "pruned $name (older than ${RETENTION_DAYS} days)"
  fi
done
log "vault holds $total dump(s)"
