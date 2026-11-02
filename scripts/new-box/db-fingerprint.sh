#!/usr/bin/env bash
# Fingerprint every table in a Postgres database: name, row count, content hash.
# Run it on the SOURCE (Neon, or the old box) and on the TARGET after a
# restore, then `diff` the outputs. Identical output = every row survived byte
# for byte; any difference names the table. The backup script uses the same
# fingerprint to prove a dump restores to what it was taken from.
#
# Hash = md5 over the SORTED md5 of each row's text form, so it is independent
# of physical row order (a restore changes it) and needs no primary key. Text
# forms are pinned (UTC, ISO dates, float digits) so two Postgres majors render
# each value identically.
#
# Usage:  bash db-fingerprint.sh [dbname] > fingerprint.txt
#         (libpq env PGHOST/PGUSER/... or a connection string as the dbname)
#         diff source.txt target.txt && echo IDENTICAL
set -euo pipefail
DB="${1:-gatetest}"

PSQL=(psql -X -q -t -A -F $'\t' -v ON_ERROR_STOP=1 -d "$DB")
SETTINGS="SET TIME ZONE 'UTC'; SET datestyle TO 'ISO, YMD'; SET intervalstyle TO 'postgres'; SET extra_float_digits TO 1; SET bytea_output TO 'hex';"

tables="$("${PSQL[@]}" -c "SELECT quote_ident(schemaname) || '.' || quote_ident(tablename)
  FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')
  ORDER BY schemaname, tablename")"

[ -n "$tables" ] || { echo "no tables in $DB" >&2; exit 1; }

while IFS= read -r t; do
  [ -n "$t" ] || continue
  # The SETTINGS prefix makes psql print a "SET" tag per statement; -q hides it.
  "${PSQL[@]}" -c "$SETTINGS SELECT '$t', count(*),
      coalesce(md5(string_agg(h, '' ORDER BY h)), 'empty')
    FROM (SELECT md5(x::text) AS h FROM $t x) s"
done <<< "$tables"
