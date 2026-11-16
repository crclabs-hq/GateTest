#!/usr/bin/env bash
# GateTest production Postgres backup and restore drill (ADR-009).
#
# Modes:
#   gatetest-db-backup.sh            nightly: fingerprint the LIVE database and
#                                    pg_dump -Fc inside one exported snapshot ->
#                                    sha256 file -> pg_restore --list -> restore
#                                    into a scratch database, which must raise no
#                                    error and equal the live fingerprint ->
#                                    retention -> optional encrypted off-box copy.
#   gatetest-db-backup.sh --verify   weekly drill: re-check the newest dump's
#                                    sha256, restore it into a scratch database,
#                                    and compare its fingerprint with the live
#                                    one recorded at dump time.
#
# Health contract (three-state, Doctrine #1). In $BACKUP_DIR:
#   LAST_OK          mtime = last dump that passed every local check
#   LAST_VERIFY_OK   mtime = last restore drill that matched
#   OFFBOX_STATE     "ok" | "not_checked <why>" | "failed <why>" for the off-box copy
#   LAST_ERROR       written on any failure; removed by the next clean nightly run
#   OFFBOX_TARGET    "unset" or the host this run used (a hostname, no secret)
# website/app/lib/backup-status.js turns these into ok / stale / failed /
# not_checked for /api/platform-status. Missing files are "not checked", never ok.
#
# Environment (all optional):
#   GATETEST_DB_NAME (gatetest)   GATETEST_DB_OSUSER (postgres; EMPTY = run
#   psql/pg_dump as the current user with libpq env, which is how the tests run)
#   GATETEST_BACKUP_DIR (/var/backups/gatetest)  GATETEST_BACKUP_KEEP (14)
#   GATETEST_FINGERPRINT_SCRIPT (/usr/local/sbin/gatetest-db-fingerprint.sh)
#   OFFBOX_HOST, OFFBOX_USER (gatetest-backup, the backup box's receive-only user),
#   GATETEST_BACKUP_STATE_DIR (/var/lib/gatetest-backup): the service's state
#   directory; the push key (.ssh/id_ed25519) and the enrolled backup server's
#   host key (.ssh/known_hosts) live under it. They are named explicitly on the
#   ssh command line: OpenSSH takes ~/.ssh from the passwd home of the user
#   (postgres -> /var/lib/postgresql), never from $HOME, so without -i and
#   UserKnownHostsFile the push could not find either (measured 2026-11-14).
#   OFFBOX_GPG_RECIPIENT: the dump is encrypted on this box to a public key
#   whose private half lives on neither box; without both host and recipient
#   no off-box copy is made and the health file says so.
set -euo pipefail

DB="${GATETEST_DB_NAME:-gatetest}"
OSUSER="${GATETEST_DB_OSUSER-postgres}"
BACKUP_DIR="${GATETEST_BACKUP_DIR:-/var/backups/gatetest}"
KEEP="${GATETEST_BACKUP_KEEP:-14}"
FINGERPRINT="${GATETEST_FINGERPRINT_SCRIPT:-/usr/local/sbin/gatetest-db-fingerprint.sh}"
OFFBOX="${OFFBOX_HOST:-}"
OFFBOX_USER="${OFFBOX_USER:-gatetest-backup}"
GPG_RECIPIENT="${OFFBOX_GPG_RECIPIENT:-}"
STATE_DIR="${GATETEST_BACKUP_STATE_DIR:-/var/lib/gatetest-backup}"
PUSH_KEY="$STATE_DIR/.ssh/id_ed25519"
KNOWN_HOSTS="$STATE_DIR/.ssh/known_hosts"
# Identity and host-key file are named, never discovered; the host key is always
# verified (no accept-new, no StrictHostKeyChecking=no).
SSH_OPTS=(-i "$PUSH_KEY" -o IdentitiesOnly=yes -o "UserKnownHostsFile=$KNOWN_HOSTS"
  -o StrictHostKeyChecking=yes -o BatchMode=yes -o ConnectTimeout=15)
TS="$(date -u +%Y%m%dT%H%M%SZ)"
SCRATCH="${DB}_restore_check"

mkdir -p "$BACKUP_DIR"
chmod 0751 "$BACKUP_DIR"   # the web app must stat the health files; dumps stay 0640
printf '%s\n' "${OFFBOX:-unset}" > "$BACKUP_DIR/OFFBOX_TARGET"
chmod 0644 "$BACKUP_DIR/OFFBOX_TARGET"

# fail <category> <text>: LAST_ERROR's first token is a fixed category word
# (snapshot|fingerprint|dump|restore_list|restore_check|verify|config) that
# backup-status.js publishes; the free text after it never leaves the box.
fail() {
  local cat="$1"; shift
  echo "$cat $(date -u +%FT%TZ) $*" | tee "$BACKUP_DIR/LAST_ERROR" >&2
  exit 1
}

# Run a Postgres client as the database OS user, or as ourselves when
# GATETEST_DB_OSUSER is empty (tests; any box where root has a role).
as_pg() {
  if [[ -n "$OSUSER" && "$(id -un)" != "$OSUSER" ]]; then sudo -u "$OSUSER" "$@"; else "$@"; fi
}
psql_q() { as_pg psql -X -Atq -v ON_ERROR_STOP=1 "$@"; }
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}
size_of() { wc -c < "$1" | tr -d ' '; }

# Restore $1 into a fresh scratch database and print its fingerprint on stdout.
# Returns non-zero when pg_restore reports ANY error (a partly restored dump must
# never become, or match, a baseline). The scratch database is dropped on every
# path out.
restore_fingerprint() {
  local dump="$1" fp rc=0
  psql_q -d postgres -c "DROP DATABASE IF EXISTS \"$SCRATCH\"" >/dev/null
  psql_q -d postgres -c "CREATE DATABASE \"$SCRATCH\" TEMPLATE template0" >/dev/null
  as_pg pg_restore --no-owner --no-privileges -d "$SCRATCH" "$dump" 2>"$BACKUP_DIR/restore.stderr" || rc=$?
  if [[ "$rc" -eq 0 ]]; then
    fp="$(as_pg bash "$FINGERPRINT" "$SCRATCH" 2>>"$BACKUP_DIR/restore.stderr")" || fp=""
  fi
  psql_q -d postgres -c "DROP DATABASE IF EXISTS \"$SCRATCH\"" >/dev/null
  [[ "$rc" -eq 0 ]] || return 1
  printf '%s' "${fp:-}"
}

# Hold one REPEATABLE READ transaction open and export its snapshot, so the dump
# and the reference fingerprint describe exactly the same data even while the
# application keeps writing. Sets SNAP; release_snapshot ends the transaction.
HOLD_DIR=""
HOLD_PID=""
take_snapshot() {
  HOLD_DIR="$(mktemp -d)"
  mkfifo "$HOLD_DIR/in"
  as_pg psql -X -Atq -v ON_ERROR_STOP=1 -d "$DB" < "$HOLD_DIR/in" > "$HOLD_DIR/out" 2> "$HOLD_DIR/err" &
  HOLD_PID=$!
  exec 9> "$HOLD_DIR/in"
  printf 'BEGIN ISOLATION LEVEL REPEATABLE READ;\nSELECT pg_export_snapshot();\n' >&9
  local i
  SNAP=""
  for i in $(seq 1 100); do
    SNAP="$(head -n 1 "$HOLD_DIR/out" 2>/dev/null || true)"
    [[ -z "$SNAP" ]] || break
    sleep 0.3
  done
  [[ -n "$SNAP" ]] || { release_snapshot; fail snapshot "could not export a snapshot of $DB: $(head -c 200 "$HOLD_DIR/err" 2>/dev/null)"; }
}
release_snapshot() {
  exec 9>&- || true
  [[ -z "$HOLD_PID" ]] || wait "$HOLD_PID" || true
  [[ -z "$HOLD_DIR" ]] || rm -rf "$HOLD_DIR"
  HOLD_PID=""; HOLD_DIR=""
}

newest_dump() { ls -1t "$BACKUP_DIR"/gatetest-*.dump 2>/dev/null | head -1 || true; }

# -- Restore drill ------------------------------------------------------------
if [[ "${1:-}" == "--verify" ]]; then
  NEWEST="$(newest_dump)"
  [[ -n "$NEWEST" ]] || fail verify "verify: no local dump found in $BACKUP_DIR"
  [[ -f "$NEWEST.sha256" && -f "$NEWEST.fingerprint" ]] || fail verify "verify: $NEWEST has no recorded sha256/fingerprint"
  [[ "$(sha256_of "$NEWEST")" == "$(cut -d' ' -f1 "$NEWEST.sha256")" ]] || fail verify "verify: $NEWEST no longer matches its recorded sha256 (the file changed on disk)"
  GOT="$(restore_fingerprint "$NEWEST")" || fail verify "verify: pg_restore of $NEWEST reported errors (see $BACKUP_DIR/restore.stderr)"
  [[ -n "$GOT" ]] || fail verify "verify: restore of $NEWEST produced no tables (see $BACKUP_DIR/restore.stderr)"
  [[ "$GOT" == "$(cat "$NEWEST.fingerprint")" ]] || fail verify "verify: restored fingerprint differs from the LIVE database's fingerprint recorded at dump time for $NEWEST"
  date -u +%FT%TZ > "$BACKUP_DIR/LAST_VERIFY_OK"
  echo "verify ok: $NEWEST restores to the recorded fingerprint ($(printf '%s\n' "$GOT" | wc -l | tr -d ' ') tables)"
  exit 0
fi

# -- Nightly dump -------------------------------------------------------------
DUMP="$BACKUP_DIR/gatetest-${TS}.dump"
# The reference fingerprint comes from the LIVE database, inside the same
# snapshot the dump reads, never from a restore: a restore that loses data must
# not be able to define what "correct" is.
take_snapshot
LIVE_FP="$(as_pg env GATETEST_FP_SNAPSHOT="$SNAP" bash "$FINGERPRINT" "$DB" 2>"$BACKUP_DIR/fingerprint.stderr")" \
  || { release_snapshot; fail fingerprint "live fingerprint of $DB failed (see $BACKUP_DIR/fingerprint.stderr)"; }
if ! as_pg pg_dump -Fc --no-owner --no-privileges --snapshot="$SNAP" -d "$DB" > "$DUMP.part"; then
  rm -f "$DUMP.part"
  release_snapshot
  fail dump "pg_dump of $DB failed"
fi
release_snapshot
mv "$DUMP.part" "$DUMP"
chmod 0640 "$DUMP"
SIZE="$(size_of "$DUMP")"
[[ "$SIZE" -gt 1024 ]] || fail dump "dump suspiciously small: $SIZE bytes"
as_pg pg_restore --list "$DUMP" >/dev/null 2>&1 || fail restore_list "pg_restore --list rejects $DUMP"
printf '%s  %s\n' "$(sha256_of "$DUMP")" "$(basename "$DUMP")" > "$DUMP.sha256"
printf '%s\n' "$LIVE_FP" > "$DUMP.fingerprint"

# A dump that cannot be restored to exactly what the live database held is not
# a backup: restore it now and compare. The weekly drill proves it again.
FP="$(restore_fingerprint "$DUMP")" || fail restore_check "restore check: pg_restore of $DUMP reported errors (see $BACKUP_DIR/restore.stderr)"
[[ -n "$FP" ]] || fail restore_check "restore check: $DUMP restored to no tables (see $BACKUP_DIR/restore.stderr)"
[[ "$FP" == "$LIVE_FP" ]] || fail restore_check "restore check: $DUMP restores to a different fingerprint than the live database had at dump time (data lost in the dump or the restore)"
echo "backup ok: ${TS} ${DUMP} ${SIZE} bytes"

# Local retention: newest $KEEP dumps, with their sidecar files.
ls -1t "$BACKUP_DIR"/gatetest-*.dump 2>/dev/null | tail -n +$((KEEP + 1)) | while IFS= read -r old; do
  rm -f "$old" "$old.sha256" "$old.fingerprint"
done

# -- Off-box copy: encrypted here, pushed, hash-verified there ------------------
offbox_refusal() {
  [[ -n "$OFFBOX" ]] || { echo "OFFBOX_HOST unset: no off-box target configured (not checked)"; return; }
  [[ -n "$GPG_RECIPIENT" ]] || { echo "OFFBOX_GPG_RECIPIENT unset: a dump never leaves this box unencrypted"; return; }
  command -v gpg >/dev/null 2>&1 || { echo "gpg not installed: cannot encrypt, so no off-box push"; return; }
  gpg --batch --list-keys "$GPG_RECIPIENT" >/dev/null 2>&1 \
    || { echo "public key $GPG_RECIPIENT is not in the keyring: cannot encrypt"; return; }
  [[ -s "$PUSH_KEY" ]] || { echo "push key missing: run gatetest-offbox-enroll"; return; }
  [[ -s "$KNOWN_HOSTS" ]] || { echo "backup server host key not enrolled: run gatetest-offbox-enroll"; return; }
}

# Turn ssh's stderr and exit code into a reason a human can act on. Fixed strings
# for everything ssh itself says (no path, no key, no address); only the receive
# script's own "refused: ..." line is passed on, sanitised and capped.
classify_ssh_failure() {
  local err="$1" rc="$2" line
  line="$(printf '%s\n' "$err" | grep -m1 'refused:' || true)"
  if [[ -n "$line" ]]; then
    line="${line#*refused:}"
    printf 'refused: %s' "${line# }" | tr -cd '[:alnum:] %().:,;_-' | cut -c1-160
  elif grep -qi 'host key verification failed' <<<"$err"; then printf 'host key verification failed'
  elif grep -qi 'permission denied' <<<"$err"; then printf 'permission denied (push key not authorised on the backup server)'
  elif grep -qiE 'timed out|connection refused|no route to host|could not resolve|network is unreachable' <<<"$err"; then printf 'connection timed out / refused'
  else printf 'ssh exit %s' "$rc"; fi
}

# The backup box (bootstrap.sh --role backup) accepts exactly two commands over
# a restricted, forced-command key (scripts/new-box/backup-receive.sh): `put NAME`
# (write-once, ciphertext in on stdin) and `sha256 NAME` (hash of the file once
# it has been sealed into the vault). There is no delete and no overwrite, and
# retention runs on that box, so nothing here can reach older backups.
PUSH_REASON=""
push_offbox() {
  local enc="$DUMP.gz.gpg" local_sha remote_sha name i
  name="gatetest-${TS}.dump.gz.gpg"
  gzip -c "$DUMP" \
    | gpg --batch --yes --trust-model always --recipient "$GPG_RECIPIENT" --encrypt --output "$enc" \
    || { rm -f "$enc"; return 1; }
  local_sha="$(sha256_of "$enc")"
  # The backup box answers a refused put (for example "disk is 85% full") on
  # stderr; keep its first line as the reason, so a full backup disk shows in
  # backups health instead of a bare failure.
  PUSH_REASON=""
  local err rc=0
  err="$(ssh "${SSH_OPTS[@]}" "$OFFBOX_USER@$OFFBOX" "put $name" < "$enc" 2>&1 >/dev/null)" || rc=$?
  if [[ "$rc" -ne 0 ]]; then
    PUSH_REASON="$(classify_ssh_failure "$err" "$rc")"
    rm -f "$enc"; return 1
  fi
  rm -f "$enc"
  # The remote holds ciphertext it cannot decrypt: verify the stored bytes. It
  # answers only once the file is sealed in the vault; allow it a minute.
  for i in 1 2 3 4 5 6 7 8 9 10 11 12; do
    remote_sha="$(ssh "${SSH_OPTS[@]}" "$OFFBOX_USER@$OFFBOX" "sha256 $name" 2>/dev/null)" || remote_sha=""
    [[ -z "$remote_sha" ]] || break
    sleep 5
  done
  PUSH_REASON="pushed but the backup server never reported the sealed file"
  [[ -z "$remote_sha" ]] || PUSH_REASON="pushed but the sealed file's sha256 differs from the local copy"
  [[ -n "$remote_sha" && "$remote_sha" == "$local_sha" ]]
}

# The local dump stands on its own, so LAST_OK is written either way and
# LAST_ERROR is cleared; the off-box leg reports through OFFBOX_STATE only.
date -u +%FT%TZ > "$BACKUP_DIR/LAST_OK"
rm -f "$BACKUP_DIR/LAST_ERROR"
REFUSAL="$(offbox_refusal)"
if [[ -n "$REFUSAL" ]]; then
  echo "not_checked ${REFUSAL}" > "$BACKUP_DIR/OFFBOX_STATE"
  echo "no off-box copy for ${TS}: ${REFUSAL}; local dump OK" >&2
elif push_offbox; then
  echo "ok" > "$BACKUP_DIR/OFFBOX_STATE"
  echo "offbox ok: ${OFFBOX}:gatetest-${TS}.dump.gz.gpg (encrypted, sealed, sha256 verified)"
else
  echo "failed push for ${TS}${PUSH_REASON:+: $PUSH_REASON}" > "$BACKUP_DIR/OFFBOX_STATE"
  echo "off-box push to ${OFFBOX} failed for ${TS}${PUSH_REASON:+ (${PUSH_REASON})}; local dump OK" >&2
fi
chmod 0644 "$BACKUP_DIR/OFFBOX_STATE"
# A configured off-box copy that failed turns the unit red; an unconfigured one
# is "not checked" and does not (it is reported, not hidden).
[[ "$(cut -d' ' -f1 "$BACKUP_DIR/OFFBOX_STATE")" != "failed" ]] || exit 1
