# ADR-003: One schema home and a forward-only migration runner

**Status:** ACCEPTED 2026-11-06 (owner instruction this session: execute the optimal path); stage 1 built, baseline from code not a prod dump. Stage 2 was done by GT-4.4 (f5f8eded). Stage 3a (the `migrate` deploy step and the schema proof in `/api/platform-status`) was authorised by Craig 2026-11-06 and is built on branch `gt-4.3-stage3a-deploy-migrate`. The text below is the design as written 2026-10-31; sections 1 and 3 carry dated corrections.
**Plan item:** GT-4.3 (`docs/plans/build-plan.json`). Unblocks GT-4.4 (driver swap) and decision D-G.

**Decision:**
1. Every table, column, index and constraint is defined once, in versioned SQL files under `website/migrations/`, applied in order, forward only, recorded in a `schema_migrations` table.
2. One runner (`website/app/lib/migrate/runner.js`, entry `scripts/db-migrate.js`, `npm run db:migrate`) applies them. It is serialised by a PostgreSQL advisory lock, so any number of processes and hosts may run it at once.
3. The runner is written against a two-method adapter, so it works on today's Neon HTTP driver and on a future pg-class driver with no new dependency now.
4. The stores stop creating tables. They verify the schema version and say "not checked" when it is behind; they never run DDL.

## 1. What is true today (measured 2026-10-31 on `gluecron/main` 98779acc)

| Fact | Evidence |
|---|---|
| 59 distinct tables are created by `CREATE TABLE IF NOT EXISTS` (the plan's "55" is stale) | `grep -rhoE "CREATE TABLE IF NOT EXISTS +[a-z_]+" website/app/lib website/app/api scripts \| sort -u` gives 63 names; 4 are words from comments (`before`, `is`, `pattern`, `silently`: `adoption-events.js:22`, `admin-lockout.ts:50`, `secrets/store-pg.js:5`, `api/db/init/route.ts:107`), so 59 |
| 82 `CREATE TABLE` sites in 39 files, all `IF NOT EXISTS` (the only lines without it are comments) | `grep -rn "CREATE TABLE" website/app/lib website/app/api scripts` |
| Widest DDL owners: `support/store.js` (7), `schema.sql` (7), `ops-app/schema.js` (5), `secrets/store-pg.js`, `password-auth-store.js`, `medic/store.js` (4 each); 37 files under `website/app/lib` own DDL | per-file `grep -c` |
| 29 `ALTER TABLE` sites and 92 `CREATE [UNIQUE] INDEX` sites, all inline in stores, nearly all `ADD COLUMN IF NOT EXISTS` repairs (`heal/store.js:82-100` alone adds 8 columns; `scan-queue-store.js:237-246`; `usage-ledger.js:307-312`) | same greps |
| Three places claim to be "the schema" and disagree: `website/app/lib/schema.sql` (7 tables), `POST /api/db/init` (`website/app/api/db/init/route.ts`, 8 `CREATE TABLE`, delegating two stores), and 35 `ensure*Table` / `ensure*Schema` definition sites in `website/app/lib` (160 mentions including call sites) | `grep -rnE "(function\|const\|let) +ensure[A-Za-z]*(Table\|Schema)[A-Za-z]*" website/app/lib` gives 35 lines; the same pattern without the keyword gives 160 |
| `customers` is altered from three files (`schema.sql:90-92`, `password-auth-store.js:32-34`, `release-notifier.js:196`); `scan_queue` from `scan-queue-store.js` and `/api/db/init` | greps above |
| DDL runs on request paths: each store creates its table lazily on first call per process (`admin-lockout.ts:50` comments the cost: "a few ms on warm Postgres") | source |
| No migration ledger, no version, no lock: two processes starting together both run every `CREATE`/`ALTER` | no `schema_migrations` or `pg_advisory` use in `website/app/lib` (`grep -rn advisory` hits only the unrelated word in `fix-cap.js`) |
| The driver is `@neondatabase/serverless` (`website/package.json:20`), HTTP, one query per request: no session, so no session-level lock and no multi-statement text | `website/app/lib/db.ts`: `neon(url)` returned as a tagged template |
| ~~Six files import the driver directly~~ **Now only `website/app/lib/db.ts` and `website/app/lib/db-driver.js` import `@neondatabase/serverless`** (GT-4.4, f5f8eded, 2026-11-06); `scripts/ops/secrets-common.js` is the one script outside the site. The adapter wraps `createSql` / `getDb()`, which both drivers serve | `grep -rn "@neondatabase" website/app scripts` |
| A real-PostgreSQL harness exists and three heavy tests use it | `tests/helpers/pg-local.js` (`startLocalPg`; extended-protocol parameters like Neon; "not checked" when binaries are missing); `tests/heavy/scan-queue-real-postgres.test.js`, `stored-score-sql-pg.test.js`, `limiter-namespaces-real-postgres.test.js` |
| The engine already lints other people's migrations (rename, drop, `ADD CONSTRAINT` without `NOT VALID`) | `src/modules/sql-migrations.js` header |

NOT CHECKED: the live production schema (needs the production `DATABASE_URL`, which agents do not hold). Whether production has tables the code no longer creates, or lacks a column a repair would add, is unknown until stage 1's dump (section 3).

## 2. Target state

**Layout.** `website/migrations/0001_baseline.sql`, `0002_<verb>_<noun>.sql`, and so on. Plain SQL, four-digit order, never renamed or edited once merged. One statement per block, blocks separated by a line `--#`. (The Neon HTTP driver cannot take multi-statement text; the separator is the same for every driver.)

**Ledger.** `schema_migrations(version INT PRIMARY KEY, name TEXT NOT NULL, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`. The checksum is SHA-256 of the file. An applied file whose checksum changed is refused with a named error: history is not rewritten.

**Runner contract** (`runMigrations(adapter, dir)` returns `{ status, applied[], current, notChecked[] }`, three states per doctrine 1):
1. Read the ledger (create it first with the only DDL the runner owns).
2. For each pending file, in order, apply it as ONE transaction whose first statement is `SELECT pg_advisory_xact_lock(<constant key>)` and whose last is `INSERT INTO schema_migrations`. The primary key is the real guard: a second runner that raced past the read fails its own insert, rolls back its DDL, re-reads the ledger and reports "applied by a peer". The lock serialises; the key makes a lost race harmless.
3. The lock is transaction-scoped on purpose: it works on a driver with no session (Neon HTTP `sql.transaction([...])`) and on a pooled `pg` client alike. A session lock would be silently useless on Neon, which is the "reports success while doing nothing" shape.
4. Output says applied, already current, or not checked (no `DATABASE_URL`, unreadable ledger, checksum drift). Exit 0 only for applied or current; never a quiet 0 for "could not reach the database".

**Adapter (the driver question).** `{ query(text, params) -> rows, transaction(statements[]) }` where a statement is `{ text, params }`. Today's adapter wraps `getDb()` (`sql.query` and `sql.transaction`). A pg-class adapter (GT-4.4) opens a client, runs `BEGIN`, the statements, `COMMIT`. The runner never imports a driver; `db.ts` is the only file that does (stage 2 folds the six stray importers into it). So GT-4.4 is one new adapter plus one new dependency, and the dependency approval (D-G, Boss Rule 2) is needed only then. The runner and every migration are written now.

**Baseline.** `0001_baseline.sql` equals the production schema: generated from `pg_dump --schema-only --no-owner` of production, normalised (sorted, no ownership, no comments), then every `CREATE` made `IF NOT EXISTS`, so applying it to production is a no-op that only writes the ledger row, while on an empty database it builds everything. Proof for GT-4.3: a fresh database built by `db:migrate` and production, both dumped and normalised, diff to nothing.

**Stores stop creating tables.** Each `ensure*` becomes `requireSchema(minVersion)`: one cached ledger read per process, returning "ok" or "not checked: schema at N, needs M" (a store reports degraded; it does not guess). No DDL on any request path. `schema.sql` and the DDL in `/api/db/init` are deleted; the route becomes a read-only schema-status endpoint (admin) or is removed.

**One home, enforced.** `tests/schema-home.test.js`: no `CREATE TABLE`, `ALTER TABLE` or `CREATE INDEX` under `website/app`, `src` (outside the SQL-lint module's own strings and fixtures) or `scripts`, except in `website/migrations/`. Control pair per doctrine 3: the test first proves its detector fires on a planted `CREATE TABLE` in a temp tree, then that comments and the lint module's strings stay quiet. During stages 1-3 the test carries an allow-list of today's files that only shrinks (a ratchet, like the corpus ceilings); stage 4 empties it.

**Rules for new migrations** (enforced by the same test plus `sql-migrations`): additive first (expand), destructive later (contract) in a separate migration after the code stopped using the thing; new NOT NULL columns carry a DEFAULT; constraints on populated tables use `NOT VALID` then `VALIDATE`; indexes on large tables use `CONCURRENTLY` in their own file, marked `--# no-transaction`. Such a file needs a session and runs only on the pg-class adapter; on Neon HTTP it is refused as "not checked", never faked.

## 3. Staged execution (each stage is its own PR, merged under the merge contract)

| Stage | Change | Retires | Needs Craig |
|---|---|---|---|
| 0 | This ADR | the claim "55 tables" | merge only |
| 1 | `website/migrations/0001_baseline.sql`, the runner, adapter, `scripts/db-migrate.js`, `tests/schema-home.test.js` (with allow-list), heavy tests on real PostgreSQL. Runs nothing in production; stores untouched | nothing yet; proves fresh == production in the test and, once dumped, against production | The read-only production schema dump (`pg_dump --schema-only`) needs the production URL, which agents do not hold. Until then the baseline is built from the 59 store definitions and marked UNVERIFIED against production |
| 2 | **DONE by GT-4.4 (f5f8eded)** — fold the six importers (and `scripts/ops/secrets-common.js`) into `db.ts`; the adapter wraps `getDb()` | 7 direct driver imports; the second definition of "how to talk to the database" | none |
| 3 | **3a built 2026-11-06 (Craig: "yes you can proceed as lead"; Boss Rule 5 go, snapshot included): `migrate` step in `deploy-on-box.sh` after the build, before the swap and restart (plan, verified `pg_dump -Fc` snapshot only when something is pending, apply; exits 19/20/21; `docs/deploy/PULL-DEPLOY.md`), `planMigrations`, `schema` in `/api/platform-status`; review fixes: Neon-aware snapshot (a pg_dump older than the server records a Neon point-in-time restore point, a non-Neon mismatch is refused, a `-pooler` host is dumped through the direct one), a dump timeout, and the one-shot operator override `/var/lib/gatetest/migrate-override`. 3b (stores to `requireSchema`) is separate.** Add `db:migrate` to the pull-deploy before the restart (`scripts/deploy/deploy-on-box.sh`); stores switch from `ensure*` to `requireSchema` in batches (about 8 stores per PR, each with its own test) | the 35 `ensure*` definition sites and their cold-path DDL, batch by batch; the allow-list shrinks each PR | Go on the deploy-path change (production deploy behaviour, Boss Rule 5); a database snapshot before the first production run |
| 4 | Delete `schema.sql`, the DDL in `/api/db/init`, any remaining inline DDL; allow-list empty | all three competing schema homes; the 82 `CREATE TABLE`, 29 `ALTER` and 92 `CREATE INDEX` sites outside migrations | none |
| 5 (GT-4.4) | pg-class adapter; the same suite green on both drivers; URL flip | Neon as a hard dependency | D-G: approve the driver dependency and the move to the estate database box |

A migration failure in stage 3 aborts the deploy before the restart, so the old build keeps serving against the old schema. The deploy already refuses to restart on a failed build; this is the same property.

## 3a. Stage 1 as built (2026-11-06)

- **Location differs from section 2.** `website/migrations/` already holds Mission Control's numbered files (ADR-008: ledger `control_migrations`, separator `--;;`, `0001_control_audit` ... `0033_self_scan_runs`), run by `website/app/lib/control/migrate.ts`, which reads every `NNNN_*.sql` at the top of that directory. Putting `0001_baseline.sql` there would collide on version 1 and make the control runner apply the baseline with the wrong separator. Stage 1 therefore lives in **`website/migrations/schema/`** (`0001_baseline.sql`, ledger `schema_migrations`, separator `--#`). The control runner ignores the subdirectory. Folding the two ledgers into one is a stage-3 item; `control_migrations` itself is created by `control/migrate.ts` and is in the baseline as a table the code creates.
- **Baseline = the schema the code creates**, not a production dump: 63 tables, written by `scripts/db-baseline-generate.js` (a one-time tool) from the DDL in 43 files (`tests/helpers/ddl-extract.js`, the one reader and the allow-list). The tables Mission Control's own files create are not repeated.
- **Proof (d)**: `tests/heavy/db-migrate-pg.test.js` builds one database with the runner and one by applying the stores' DDL statements in file order, and compares the normalised `pg_dump --schema-only`: identical. The stores' `ensure*` functions are not exported (most are private, several are TypeScript), so the statements are read statically from the source; that the stores execute exactly those statements is covered store by store as stage 3 converts them.
- **Found, not in the baseline:** `infra/postgres/gatetest-scan-role.sql` (run by a database owner, not the app) creates `scan_job_credentials` and adds `scan_queue.claim_token` alongside role and row-level-security setup. Its owner and grants are not the app's, so whether it joins a migration is a stage-3 decision; the extractor roots (`website/app`, `scripts`, `src`, `lib`) do not read `infra/`.
- **NOT CHECKED:** equality with the live production schema (still needs the read-only dump), and column order in production (a table that grew by repairs has them in history order).
- **Ratchet:** `tests/schema-home.test.js` fails on DDL in a file not on the allow-list (43 today) and on an allow-list entry with no DDL left; it ties the baseline's tables and indexes to the allow-listed files both ways. The runner's own ledger table is the only exempt DDL.

## 4. Testing

- Heavy tests on `tests/helpers/pg-local.js`: (a) a fresh database plus `db:migrate` produces every baseline table; (b) running it twice applies nothing the second time; (c) five concurrent runners against one database apply each migration exactly once and all report success (the race the lock and primary key exist for); (d) an edited applied file is refused with the checksum error and a non-zero exit; (e) a migration that fails midway leaves no half-applied DDL and no ledger row; (f) the ledger-unreadable and no-URL paths print "not checked" and exit non-zero (positive control: the same harness with a good URL passes).
- Fast tests: file ordering and gap detection, separator parsing, checksum, adapter contract with a fake driver, the `schema-home` detector control pair, and a drift test tying the baseline's table list to the allow-list so the two cannot disagree.
- Parameters go through `pg-local`'s extended protocol, so a statement that needs a cast fails here as it would on Neon.
- Where PostgreSQL binaries are missing the heavy tests say NOT CHECKED, never pass silently (existing harness behaviour). Stage 1 verifies the merge gate's runner has the binaries before relying on it (the gate already runs `scan-queue-real-postgres`).

## 5. Rollback

- Migrations are forward-only. Undoing a change is a new migration (a contract step) or a restore from the pre-stage-3 snapshot. There are no `down` files: untested down scripts are what fail at 3 a.m.
- Stages 1 and 2 are code-only and revert with the PR. Stage 3 reverts by removing the deploy line; unconverted stores still carry their `ensure*`, and converted stores keep working because the baseline is a no-op on a schema that already matches. Stage 4 deletes the safety net, so it waits one full release after stage 3 with no "schema behind" degraded reports.
- Production risk of the baseline is nil by construction (all `IF NOT EXISTS`, ledger insert only); the snapshot is for the first migration after it.

## 6. Cost

- New dependencies: none. The runner is about 150 lines of CJS on `node:crypto` and `node:fs`.
- Runtime: one ledger read per process start, replacing the per-store DDL round trips that run on first request today.
- CI: PostgreSQL is already started for three heavy tests; the new heavy tests add seconds.
- People: every future schema change is one SQL file plus its test, instead of a hunt through 37 files.

## 7. Alternatives rejected

- **Adopt a migration library (drizzle-kit, node-pg-migrate, Prisma Migrate, Flyway, Knex).** A new dependency (Boss Rule 2); most want a `pg` driver that is not approved until D-G; none works over Neon HTTP's no-session model without an adapter anyway. The runner we need is small, and the design ports to a library later if ever wanted.
- **Keep `CREATE IF NOT EXISTS` in stores and document it.** This is today: no ordering across tables, no record of what ran, no lock, cold-path DDL, `customers` altered from three files, three "schemas" that disagree.
- **Run migrations at application boot.** Races across processes and hosts, breaks the stateless control plane rule (no long work in a request), and a failed migration would take the serving process down. A deploy step fails before the restart instead.
- **Session-level advisory lock.** Useless on the Neon HTTP driver (each query is its own session) and fails silently there; a transaction-scoped lock works on both.
- **`down` migrations.** See rollback.
- **Generate migrations from a typed schema (ORM).** Rewrites 37 stores: a different project and an architectural change that needs Craig.

## 8. Steps that need Craig's hands

1. Approve this ADR (merge).
2. Stage 1: the read-only production schema dump, or authorise a session that holds the production URL to run it. Nothing is written.
3. Stage 3: go on adding `db:migrate` to the pull-deploy, and a database snapshot beforehand (Boss Rule 5). **Given by Craig 2026-11-06 ("yes you can proceed as lead"); the snapshot is taken by the deploy itself before every apply that has something pending.**
4. Stage 5 / D-G: approve the pg-class driver dependency and the database move. Recommended after stage 2, when `db.ts` is the only importer.

Nothing in stages 0-2 touches production, money, pricing, DNS or customer data.
