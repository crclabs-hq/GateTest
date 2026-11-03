#!/usr/bin/env bash
# Wire gatetest-1's nightly off-box push to the backup box (ADR-009). Root, once.
#
#   gatetest-offbox-enroll <backup-host> <host-key-fingerprint> <recipient-pubkey-file> <recipient-fingerprint>
#
# The two fingerprints are PUBLIC values printed by the backup box's bootstrap
# (SSH host key) and by Craig's `gpg --fingerprint` (the recipient key); this
# script checks what it fetches against them, so neither is trusted on first
# use. The recipient's PRIVATE key lives on neither box (Craig's Mac or password
# manager); this box only ever holds the public half and encrypts to it.
# It writes OFFBOX_HOST and OFFBOX_GPG_RECIPIENT into /etc/gatetest/backup.env
# (the backup units read it) and prints no secret.
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
host="${1:?usage: $0 <backup-host> <ssh-host-key-sha256-fingerprint> <recipient-pubkey-file> <recipient-fingerprint>}"
want_ssh="${2:?missing ssh host key fingerprint (SHA256:...)}"
pubfile="${3:?missing recipient public key file}"
want_gpg="$(printf '%s' "${4:?missing recipient fingerprint}" | tr -d ' ' | tr 'a-f' 'A-F')"
HOME_DIR="/var/lib/gatetest-backup"
ENVF="/etc/gatetest/backup.env"

[[ "$host" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*$ ]] || { echo "bad host name" >&2; exit 1; }
[[ "$want_ssh" =~ ^SHA256:[A-Za-z0-9+/]{43}$ ]] || { echo "bad ssh fingerprint" >&2; exit 1; }
[[ "$want_gpg" =~ ^[0-9A-F]{40}$ ]] || { echo "bad recipient fingerprint (40 hex)" >&2; exit 1; }

scan="$(mktemp)"; gnupg="$(mktemp -d)"
trap 'rm -rf -- "${scan:?}" "${gnupg:?}"' EXIT
ssh-keyscan -t ed25519 -T 15 "$host" > "$scan" 2>/dev/null
[ -s "$scan" ] || { echo "no ed25519 host key from $host: not enrolled (not checked)" >&2; exit 1; }
got_ssh="$(ssh-keygen -lf "$scan" | awk '{print $2}' | head -n 1)"
[ "$got_ssh" = "$want_ssh" ] || { echo "host key does not match the fingerprint the backup box printed: not enrolled" >&2; exit 1; }

gpg --homedir "$gnupg" --batch --import "$pubfile" 2>/dev/null
got_gpg="$(gpg --homedir "$gnupg" --batch --with-colons --list-keys 2>/dev/null | awk -F: '$1=="fpr"{print $10; exit}')"
[ "$got_gpg" = "$want_gpg" ] || { echo "the key file is not the recipient fingerprint given: not enrolled" >&2; exit 1; }

install -d -o postgres -g postgres -m 0700 "$HOME_DIR" "$HOME_DIR/.ssh" "$HOME_DIR/.gnupg"
install -m 0600 -o postgres -g postgres "$scan" "$HOME_DIR/.ssh/known_hosts"
runuser -u postgres -- env HOME="$HOME_DIR" gpg --batch --import "$pubfile" 2>/dev/null
touch "$ENVF"; chmod 0600 "$ENVF"
{ sed -E '/^(OFFBOX_HOST|OFFBOX_GPG_RECIPIENT)=/d' "$ENVF"; printf 'OFFBOX_HOST=%s\nOFFBOX_GPG_RECIPIENT=%s\n' "$host" "$want_gpg"; } > "$ENVF.new"
chmod 0600 "$ENVF.new"; mv "$ENVF.new" "$ENVF"
echo "enrolled: the next nightly run pushes encrypted dumps to $host; backups.status turns ok only after a verified push"
