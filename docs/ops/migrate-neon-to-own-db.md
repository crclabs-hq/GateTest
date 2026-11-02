# Cutover runbook: Neon to GateTest's own PostgreSQL

Craig 2026-11-02: box 161 will be destroyed, so GateTest gets its own small local PostgreSQL on its new box. This runbook moves the data. Tool: `scripts/migrate/neon-to-local.sh` (node implementation `neon-to-local.js`, proven by `tests/heavy/neon-to-local-migrate-pg.test.js` on a scratch server with the real schema).

**Steps that need Craig's hands are marked `[CRAIG]`.** Everything else the operator session runs on the new box.

## What the tool does (and refuses)

- Reads `SOURCE_DATABASE_URL` (Neon) and `TARGET_DATABASE_URL` (local) from the environment only. Neither is ever an argument or printed; tool output is scrubbed of hosts, users and passwords.
- `--dry-run`: read-only report of the source server version, extensions, every table with rows and size, and whether the local `pg_dump` is new enough. Writes nothing.
- Full run: refuses unless (1) `pg_dump` major >= the Neon server major, (2) the target server major >= the source major, (3) every source extension is available on the target (it names the missing ones), (4) the target has no user tables. Then `pg_dump --format=custom --no-owner --no-privileges`, `pg_restore --single-transaction --exit-on-error` (a failed restore leaves the target empty), then verification.
- Verification, per table on both sides: row count, index count, and a sha256 content fingerprint over every row's text in C-collation order (session timezone, datestyle and float digits are pinned). Per sequence: the next value must exceed the column maximum. Any difference prints the table name and exits 1. A source with no user tables is refused, not passed.
- Catalog comparison: per schema, the counts of constraints, column defaults, functions, views, materialized views, sequences and triggers, plus large objects, must match between source and target.
- **What verification does not cover.** Row content is fingerprinted only for ordinary and partitioned tables, and indexes only by count. Views, materialized view contents, function bodies, constraint definitions, defaults and large-object contents are carried by `pg_dump`/`pg_restore` and checked only by the catalog counts above, not by content. A grep of `website/app` (2026-11-02) found no use of large objects, views, materialized views, standalone sequences or partitions, so these counts are expected to be near zero.
- Use the **direct** Neon connection string, not the pooled one: the pooled host (`-pooler` in the hostname) rejects the session options the tool pins, so the tool refuses it with a message. Connection parameters are mapped to libpq (`sslmode`, `channel_binding`, `sslrootcert`, `sslcert`, `sslkey`, `connect_timeout`, `application_name`, `host`); any other parameter is refused rather than dropped.
- Dump files live in a private `gt-migrate-*` directory under the temp dir and are deleted on exit. The tool also removes any such directory older than a day on start and logs its path.
- `--verify-only`: re-runs the verification against an already restored target (use after the cutover window to prove nothing drifted).
- Exit codes: 0 verified, 1 mismatch (tables named), 2 refused, 3 a tool failed.
- Needs `psql`, `pg_dump`, `pg_restore` (set `PG_BIN_DIR` if they are not on PATH).

## There is no maintenance or read-only mode

Measured 2026-11-02: nothing in `website/` implements a maintenance page or a read-only switch (`/admin/secrets` goes read-only only when its master key is missing, which is not a freeze). So the freeze is a hard one: the site is down for the window. The dump of a small database takes seconds to minutes; announce the window first. Stripe and GitHub redeliver webhooks that fail while the site is down. Do not use `--verify-only` as a substitute for a freeze: a write between dump and verify shows up as a mismatch.

## Sequence

0. **`[CRAIG]` FIRST AND LOUDEST: carry the vault master key off box 161 before 161 is destroyed.** Copy `/opt/gatetest/website/.env.local` from box 161 to the new box at the same path (chmod 600) *before anything else*, at minimum `GATETEST_SECRETS_MASTER_KEY`, `GATETEST_SECRETS_MASTER_KEY_NEXT` (if set) and `CRON_SECRET`. The vault rows (`/admin/secrets`) are encrypted with that key and move with the data; without the same key they are unreadable forever, and no copy of it exists anywhere else (secrets flow keyboard to env file, never chat). Do not proceed until Craig confirms the file is on the new box.
1. **`[CRAIG]`** Provide the Neon connection string to the operator on the new box as an environment variable in a shell (not in chat): `export SOURCE_DATABASE_URL=...`. Neon is read-only to this tool.
2. Operator: create the empty local database and role on the new box; `export TARGET_DATABASE_URL=postgresql://<role>:<pw>@127.0.0.1/<db>`. The driver swap (the PR that lets `website/app/lib/db.ts` talk to a local server) must already be on `main` and deployed to the new box, or the site cannot use the new database. Check the deployed commit first (`/api/platform-status`).
3. Operator, before the freeze (safe to repeat): `scripts/migrate/neon-to-local.sh --dry-run`. Read the Postgres version, extensions and table list; install a matching `postgresql-client` and any missing extension on the target server if it says so. Estimate the dump size.
4. Freeze writes (the window starts): `systemctl stop gatetest-tick.timer gatetest-watches.timer gatetest-pull-deploy.timer`, then `systemctl stop 'gatetest-web@*'` and let any running tick service finish (`systemctl is-active gatetest-tick.service gatetest-watches.service` reports inactive).
5. Operator: `scripts/migrate/neon-to-local.sh`. Expect `VERIFIED: N table(s)`. Anything else: stop, do not cut over; the target is still empty on a restore failure, or drop and recreate the target database after a mismatch and investigate (`--verify-only` re-checks without redoing the dump).
   After an **aborted** run (killed shell, lost connection), check the temp directory (`ls -d "${TMPDIR:-/tmp}"/gt-migrate-*`) and remove what is there: it holds a full copy of the data.
6. Switch the connection: in `/opt/gatetest/website/.env.local` set `DATABASE_URL` to the local URL (the master key line stays unchanged). Do not leave the Neon URL in the file as a comment; the rollback value stays with Craig.
7. Operator: `systemctl start 'gatetest-web@3000'` (the instance the box uses), then check `/api/status` (no missing env, database reachable) and `/api/platform-status` (deployed commit, not "unknown"). Check `/admin/secrets` lists the secret names (proves the master key opens the moved vault rows). Start `gatetest-secrets-apply` if its path unit has not already re-rendered `platform.env`.
8. Unfreeze: `systemctl start gatetest-tick.timer gatetest-watches.timer gatetest-pull-deploy.timer`. Watch one tick and one watches run succeed (`journalctl -u gatetest-tick.service -n 20`).
9. `[CRAIG]` Run one real scan end to end (and, if convenient, a Stripe test-mode checkout) and confirm it completes on the new database.

## Rollback

Until step 8 completes, rollback is: stop the web unit, set `DATABASE_URL` back to the Neon value, start the web unit. Neon was only ever read, so it holds every row as of the freeze. After unfreeze, rows written to the new database are not on Neon; rolling back then loses them, so decide within minutes or accept the loss. **Leave Neon untouched as the fallback for 14 days** after a clean cutover: do not delete the project, rotate its credentials or shrink its plan until then. (`--verify-only` is meaningful only while writes are frozen; after unfreeze rely on `/api/status` and real scans.)

After the 14 days `[CRAIG]` decides whether to retire Neon (Boss Rule 9: it holds user data; keep a final custom-format dump somewhere Craig controls before deleting anything). The legal sub-processor list (`website/app/legal/_facts.js`) names Neon and must change in the same commit that retires it (Sync Rule).

## Craig's hands, in order

1. Carry `.env.local` (master key, `CRON_SECRET`) from box 161 to the new box. **Before 161 is destroyed.**
2. Hand the Neon connection string to the operator shell (environment variable, never chat).
3. Approve the freeze window.
4. Run or approve the end-to-end scan check after unfreeze.
5. After 14 days: decide Neon retirement and the sub-processor list change.
