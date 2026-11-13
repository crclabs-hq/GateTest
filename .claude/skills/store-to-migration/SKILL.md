---
name: store-to-migration
description: Convert a store from request-time DDL to the migration runner (ADR-003 stage 3b), or add a column or table. Use when asked to convert a store, remove CREATE TABLE from a lib, add a migration, or fix a lazy-schema finding.
---

# store-to-migration

Design and the stage plan: `docs/plans/ADR-003-schema-and-migrations.md`. This skill is the order of work and the traps found in batches 2 and 3a.

## The pieces (read, do not restate)

- The guard: `website/app/lib/migrate/require-schema.js` (`assertSchema`, `requireSchema`, `SchemaNotCheckedError`).
- The schema home: `website/migrations/schema/0001_baseline.sql`.
- A converted store to copy: `website/app/lib/support/store.js`.
- Test hooks for the ledger: `tests/helpers/schema-ledger.js`.
- The ratchet lists `DDL_ALLOW_LIST` and `CONVERTED_STORES`: `tests/helpers/ddl-extract.js`, judged by `tests/schema-home.test.js`.
- Heavy proof against a real Postgres: `tests/heavy/stores-schema-pg.test.js`.
- Lazy-schema controls: `tests/lazy-schema-first.test.js`.

## Steps

1. Claim the store file and its tests (`scripts/work-claims.js`, see `merge-contract`).
2. Match every table, column, index and constraint you remove to a line in the baseline before deleting it. One with no match stops the work: report it, do not invent the line.
3. Replace the request-time DDL with the guard, as the example store does.
4. Callers catch only the error whose code is `schema_not_checked` and answer 503 with `{state:"not_checked"}` having run zero statements. Every other error is left as it was.
5. Auth, lockout, session, secrets and spend-guard paths fail CLOSED on not_checked: no request is let through because the schema could not be confirmed.
6. Unit tests that touch the store need the ledger hooks: `ledger.at(1)` in beforeEach, `ledger.reset()` in afterEach. A suite far from the store can break, so run the whole fast suite, not the store's own file.
7. Heavy pg tests become migrate-first. Two heavy proofs move with each batch: `tests/heavy/db-migrate-pg.test.js` (check d) omits the tables claimed in `CONVERTED_STORES`, and `tests/heavy/neon-to-local-migrate-pg.test.js` seeds its source walk from the baseline blocks, because a converted store no longer carries its DDL.
8. Report the `CONVERTED_STORES` and `STORES` entries in your hand-back. Only the orchestrator edits the shared ratchet files.

## Traps

- The fake-fix detector (`src/core/test-integrity-rules.js`, rule assertion-removed) flags a deleted DDL-shape assertion. Re-assert it against the baseline text under the same operand name.
- A deliberate fake secret in a test needs the line comment `gluecron:allow-secret` followed by a reason.
- A positive control in `tests/lazy-schema-first.test.js` must name a table that is still created lazily. After your conversion yours may not be; pick another.
- A one-time data fix you removed from the store is NOT CHECKED against production. Say so in the PR.

Evals: `evals/positive.md`, `evals/negative.md`.
