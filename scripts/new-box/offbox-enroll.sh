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
#
# "Enrolled" is printed only after the PUSH ITSELF is proven from the service's
# point of view: the same ssh call the nightly backup makes (as the postgres
# user, with the push key and known_hosts named explicitly, because OpenSSH
# takes ~/.ssh from the passwd home, not $HOME), asking the backup server for
# the hash of a file that cannot exist. Exit 3 from the forced command means
# "connected, authenticated, command ran, no such file" = success. Anything else
# fails the enrolment, and a failed enrolment puts the env file and known_hosts
# back as they were (the imported PUBLIC recipient key stays in the keyring).
#
# GATETEST_ENROLL_UNPRIVILEGED=1 is for tests only: it skips the root check, the
# postgres ownership and runuser; the state dir and env file are overridable
# with GATETEST_BACKUP_STATE_DIR and GATETEST_BACKUP_ENV.
set -euo pipefail
trap 'echo "enrolment failed at line $LINENO: not enrolled" >&2' ERR

UNPRIV="${GATETEST_ENROLL_UNPRIVILEGED:-}"
if [ -z "$UNPRIV" ]; then
  [ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
fi
host="${1:?usage: $0 <backup-host> <ssh-host-key-sha256-fingerprint> <recipient-pubkey-file> <recipient-fingerprint>}"
want_ssh="${2:?missing ssh host key fingerprint (SHA256:...)}"
pubfile="${3:?missing recipient public key file}"
want_gpg="$(printf '%s' "${4:?missing recipient fingerprint}" | tr -d ' ' | tr 'a-f' 'A-F')"
HOME_DIR="${GATETEST_BACKUP_STATE_DIR:-/var/lib/gatetest-backup}"
ENVF="${GATETEST_BACKUP_ENV:-/etc/gatetest/backup.env}"
OFFBOX_USER="${OFFBOX_USER:-gatetest-backup}"
KEY="$HOME_DIR/.ssh/id_ed25519"
KNOWN="$HOME_DIR/.ssh/known_hosts"
OWNER=(-o postgres -g postgres)
RUN_AS=(runuser -u postgres -- env "HOME=$HOME_DIR")
if [ -n "$UNPRIV" ]; then OWNER=(); RUN_AS=(env "HOME=$HOME_DIR"); fi

die() { trap - ERR; echo "$1: not enrolled" >&2; exit 1; }

[[ "$host" =~ ^[A-Za-z0-9][A-Za-z0-9.-]*$ ]] || die "bad host name"
[[ "$want_ssh" =~ ^SHA256:[A-Za-z0-9+/]{43}$ ]] || die "bad ssh fingerprint"
[[ "$want_gpg" =~ ^[0-9A-F]{40}$ ]] || die "bad recipient fingerprint (40 hex)"
[ -r "$pubfile" ] && [ -s "$pubfile" ] || die "cannot read the recipient public key file $pubfile (missing, empty or not readable by root)"
[ -s "$KEY" ] || die "no push key at $KEY (bootstrap creates it; run it before enrolling)"

scan="$(mktemp)"; gnupg="$(mktemp -d)"; pubdir="$(mktemp -d)"; undo="$(mktemp -d)"
STARTED=0; DONE=0
# A failed enrolment leaves the box as it was: restore the two files it wrote.
cleanup() {
  local rc=$?
  if [ "$STARTED" = 1 ] && [ "$DONE" = 0 ]; then
    for pair in "env:$ENVF" "known:$KNOWN"; do
      tag="${pair%%:*}"; dest="${pair#*:}"
      if [ -f "$undo/$tag.had" ]; then cp -p "$undo/$tag.had" "$dest"; else rm -f -- "$dest"; fi
    done
    echo "rolled back: $ENVF and $KNOWN are as they were before this run" >&2
  fi
  rm -rf -- "${scan:?}" "${gnupg:?}" "${pubdir:?}" "${undo:?}"
  return "$rc"
}
trap cleanup EXIT

ssh-keyscan -t ed25519 -T 15 "$host" > "$scan" 2>/dev/null || true
[ -s "$scan" ] || die "no ed25519 host key from $host (not checked)"
got_ssh="$(ssh-keygen -lf "$scan" | awk '{print $2}' | head -n 1)"
[ "$got_ssh" = "$want_ssh" ] || die "host key does not match the fingerprint the backup box printed"

imp="$(gpg --homedir "$gnupg" --batch --import "$pubfile" 2>&1)" || die "gpg could not import $pubfile: $(printf '%s' "$imp" | head -n 1 | cut -c1-160)"
got_gpg="$(gpg --homedir "$gnupg" --batch --with-colons --list-keys 2>/dev/null | awk -F: '$1=="fpr"{print $10; exit}')"
[ "$got_gpg" = "$want_gpg" ] || die "the key file is not the recipient fingerprint given"

install -d ${OWNER[@]+"${OWNER[@]}"} -m 0700 "$HOME_DIR" "$HOME_DIR/.ssh" "$HOME_DIR/.gnupg"
# The postgres user imports from a copy it can read: the original may sit in a
# directory only root can enter (that made this step exit 2 with no message).
chmod 0755 "$pubdir"; install -m 0644 "$pubfile" "$pubdir/recipient.asc"

# From here on the box changes; remember what was there.
STARTED=1
[ ! -f "$ENVF" ] || cp -p "$ENVF" "$undo/env.had"
[ ! -f "$KNOWN" ] || cp -p "$KNOWN" "$undo/known.had"
install -m 0600 ${OWNER[@]+"${OWNER[@]}"} "$scan" "$KNOWN"
imp="$("${RUN_AS[@]}" gpg --batch --import "$pubdir/recipient.asc" 2>&1)" || die "gpg could not import the recipient key into the backup keyring: $(printf '%s' "$imp" | head -n 1 | cut -c1-160)"
mkdir -p "$(dirname "$ENVF")"
touch "$ENVF"; chmod 0600 "$ENVF"
{ sed -E '/^(OFFBOX_HOST|OFFBOX_GPG_RECIPIENT)=/d' "$ENVF"; printf 'OFFBOX_HOST=%s\nOFFBOX_GPG_RECIPIENT=%s\n' "$host" "$want_gpg"; } > "$ENVF.new"
chmod 0600 "$ENVF.new"; mv "$ENVF.new" "$ENVF"

# Prove the push, exactly as the nightly makes it.
rc=0
out="$("${RUN_AS[@]}" ssh -i "$KEY" -o IdentitiesOnly=yes -o "UserKnownHostsFile=$KNOWN" \
  -o StrictHostKeyChecking=yes -o BatchMode=yes -o ConnectTimeout=15 \
  "$OFFBOX_USER@$host" "sha256 gatetest-00000000T000000Z.dump.gz.gpg" 2>&1 </dev/null)" || rc=$?
if [ "$rc" -ne 0 ] && [ "$rc" -ne 3 ]; then
  reason="$(printf '%s\n' "$out" | { grep -v '^$' || true; } | head -n 1 | tr -cd '[:alnum:] %().:,;_-' | cut -c1-160)"
  die "the push does not work as the postgres user (ssh exit $rc${reason:+: $reason}); is the push key from $KEY.pub authorised on $host?"
fi
DONE=1
echo "enrolled: the push to $host authenticates as the postgres user; the next nightly run pushes encrypted dumps; backups.status turns ok only after a verified push"
