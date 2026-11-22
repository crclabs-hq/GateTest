// A destructive migration blocks only when it is NEW (a diff). Applied history in a whole-repo scan is one grouped
// advisory note, never N blockers (holdout, 20 unseen public repos: 215 blocking findings, every one in an applied
// file). Fixtures are shaped like the real holdout files (documenso, umami, mealie). Control pairs: each quiet
// shape has the fire shape beside it.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const SqlMigrationsModule = require('../src/modules/sql-migrations');
const DataIntegrityModule = require('../src/modules/data-integrity');
const { diffConfig } = require('./helpers/migration-diff');

const PRISMA_DOC = 'prisma/migrations/20230912011344_reverse_document_data_relation/migration.sql';
const DOCUMENSO = [
  'ALTER TABLE "Document" ADD COLUMN "documentDataId" TEXT;',
  '',
  '-- Reverse relation foreign key ids',
  'UPDATE "Document" SET "documentDataId" = "DocumentData"."id" FROM "DocumentData" WHERE "Document"."id" = "DocumentData"."documentId";',
  '',
  '-- AlterColumn',
  'ALTER TABLE "Document" ALTER COLUMN "documentDataId" SET NOT NULL;',
  '',
  '-- AlterTable',
  'ALTER TABLE "DocumentData" DROP COLUMN "documentId";',
  '',
].join('\n');

function makeResult() {
  return { checks: [], addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); } };
}

describe('destructive migrations: new blocks, history is advisory', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sqlhist-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  const plant = (rel, text) => {
    const abs = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  };
  const sql = async (cfg) => { const r = makeResult(); await new SqlMigrationsModule().run(r, cfg); return r.checks; };
  const di = async (cfg) => { const r = makeResult(); await new DataIntegrityModule().run(r, cfg); return r.checks; };
  const errors = (checks) => checks.filter((c) => !c.passed && c.severity === 'error');
  const names = (checks, prefix) => checks.filter((c) => !c.passed && c.name.startsWith(prefix)).map((c) => c.name);

  it('FIRE (diff): the documenso migration, added in the diff, still reports its DROP COLUMN as an error', async () => {
    plant(PRISMA_DOC, DOCUMENSO);
    const checks = await sql(diffConfig(tmp, [PRISMA_DOC]));
    assert.strictEqual(names(checks, 'sql:drop-column:').length, 1);
    assert.strictEqual(errors(checks).length, 1);
  });

  it('QUIET (whole repo): the same file is history: no blocker, one grouped info note that says what was not checked', async () => {
    plant(PRISMA_DOC, DOCUMENSO);
    plant('prisma/migrations/20240101000000_drop_old/migration.sql', 'DROP TABLE "Legacy";\nALTER TABLE "User" DROP COLUMN "x";\n');
    const checks = await sql({ projectRoot: tmp });
    assert.deepStrictEqual(errors(checks), []);
    const note = checks.filter((c) => c.name === 'sql:historical-destructive');
    assert.strictEqual(note.length, 1);
    assert.strictEqual(note[0].severity, 'info');
    assert.match(note[0].message, /^2 historical migration\(s\) contain destructive statements/);
    assert.match(note[0].message, /Not checked as blockers.*--diff/);
  });

  it('CONTROL: under --diff the walk reads only the changed migration, the old one is not reported', async () => {
    plant(PRISMA_DOC, DOCUMENSO);
    const fresh = 'prisma/migrations/20250101000000_new/migration.sql';
    plant(fresh, 'ALTER TABLE "User" DROP COLUMN "x";\n');
    const mod = new SqlMigrationsModule();
    mod._incrementalContext = { changedFilesAbs: new Set([path.join(tmp, fresh)]) };
    const r = makeResult();
    await mod.run(r, { projectRoot: tmp });
    const drops = names(r.checks, 'sql:drop-column:');
    assert.strictEqual(drops.length, 1);
    assert.match(drops[0], /20250101000000_new/);
  });

  it('FIRE (diff): DROP TABLE with no recreate, SET NOT NULL with no backfill, ADD COLUMN NOT NULL on an existing table, TRUNCATE', async () => {
    plant('migrations/001_a.sql', 'DROP TABLE "Legacy";\n');
    plant('migrations/002_b.sql', 'ALTER TABLE "User"\n  ALTER COLUMN "email" SET NOT NULL;\n');
    plant('migrations/003_c.sql', 'ALTER TABLE "User" ADD COLUMN "age" INTEGER NOT NULL;\n');
    plant('migrations/004_d.sql', 'TRUNCATE TABLE "Session";\n');
    const checks = await sql(diffConfig(tmp));
    assert.strictEqual(names(checks, 'sql:drop-table:').length, 1);
    assert.strictEqual(names(checks, 'sql:set-notnull:').length, 1);
    assert.strictEqual(names(checks, 'sql:add-notnull-no-default:').length, 1);
    assert.strictEqual(names(checks, 'sql:truncate:').length, 1);
  });

  it('QUIET (diff): drop and recreate of a materialized view in one file (umami 04_add_tag.sql); FIRE beside it: a table drop', async () => {
    plant('db/clickhouse/migrations/04_add_tag.sql', [
      'ALTER TABLE umami.website_event ADD COLUMN "tag" String AFTER "event_name";',
      '-- update materialized view',
      'DROP TABLE umami.website_event_stats_hourly_mv;',
      '',
      'CREATE MATERIALIZED VIEW umami.website_event_stats_hourly_mv',
      'TO umami.website_event_stats_hourly',
      'AS SELECT website_id FROM umami.website_event;',
    ].join('\n'));
    const quiet = await sql(diffConfig(tmp));
    assert.deepStrictEqual(names(quiet, 'sql:drop-table'), []);
    const quietDi = await di(diffConfig(tmp));
    assert.deepStrictEqual(names(quietDi, 'data:migration-drop'), []);
    plant('db/clickhouse/migrations/05_drop.sql', 'DROP TABLE umami.website_event_stats_hourly;\n');
    const fire = await sql(diffConfig(tmp));
    assert.strictEqual(names(fire, 'sql:drop-table:').length, 1);
    const fireDi = await di(diffConfig(tmp));
    assert.strictEqual(names(fireDi, 'data:migration-drop').length, 1);
  });

  it('QUIET (diff): SET NOT NULL after an UPDATE backfill of that column; FIRE: the backfill is of another column or table', async () => {
    plant(PRISMA_DOC, DOCUMENSO.split('\n').filter((l) => !/DROP COLUMN/.test(l)).join('\n'));
    assert.deepStrictEqual(names(await sql(diffConfig(tmp)), 'sql:set-notnull:'), []);
    plant(PRISMA_DOC, DOCUMENSO.replace('SET "documentDataId" =', 'SET "other" ='));
    assert.strictEqual(names(await sql(diffConfig(tmp)), 'sql:set-notnull:').length, 1);
    plant(PRISMA_DOC, DOCUMENSO.replace('UPDATE "Document" SET', 'UPDATE "Elsewhere" SET'));
    assert.strictEqual(names(await sql(diffConfig(tmp)), 'sql:set-notnull:').length, 1);
  });

  it('QUIET (diff): ADD COLUMN NOT NULL on a table created in the same migration; FIRE: on a table created elsewhere', async () => {
    plant('migrations/001.sql', 'CREATE TABLE "Fresh" ("id" TEXT PRIMARY KEY);\nALTER TABLE "Fresh" ADD COLUMN "n" INTEGER NOT NULL;\n');
    assert.deepStrictEqual(names(await sql(diffConfig(tmp)), 'sql:add-notnull-no-default'), []);
    plant('migrations/002.sql', 'ALTER TABLE "Old" ADD COLUMN "n" INTEGER NOT NULL;\n');
    assert.strictEqual(names(await sql(diffConfig(tmp)), 'sql:add-notnull-no-default').length, 1);
  });

  it('QUIET (diff): DROP INDEX recreated in the same file; FIRE: a bare DROP INDEX', async () => {
    plant('migrations/001.sql', 'DROP INDEX "a_idx";\nCREATE INDEX "a_idx" ON "T"("c");\n');
    assert.deepStrictEqual(names(await sql(diffConfig(tmp)), 'sql:drop-index-not-concurrent'), []);
    plant('migrations/002.sql', 'DROP INDEX "b_idx";\n');
    assert.strictEqual(names(await sql(diffConfig(tmp)), 'sql:drop-index-not-concurrent').length, 1);
  });

  it('TOKEN not substring (mealie alembic): a function named truncate_normalized_fields and a log line are not a TRUNCATE', async () => {
    plant('alembic/versions/2025-02-09_7cf3054cbbcc_remove_instructions_index.py', [
      'def truncate_normalized_fields() -> None:',
      '    try:',
      '        pass',
      '    except Exception:',
      '        logger.exception(f"Failed to truncate normalized fields for {model.__name__}")',
      '    truncate_normalized_fields()',
    ].join('\n'));
    const quiet = await di(diffConfig(tmp));
    assert.deepStrictEqual(names(quiet, 'data:migration-truncate'), []);
    plant('alembic/versions/2025-02-10_aaaa_wipe.py', 'def upgrade():\n    op.execute("TRUNCATE TABLE users")\n');
    assert.strictEqual(names(await di(diffConfig(tmp)), 'data:migration-truncate').length, 1);
  });

  it('HOSTED shape: a hosted run (hosted: true, no engine diff) keeps every finding with file and line for the attribution layer, in both modules', async () => {
    plant(PRISMA_DOC, DOCUMENSO);
    plant('drizzle.config.ts', 'export default {};\n');
    plant('drizzle/0001_wipe.sql', 'TRUNCATE TABLE users;\n');
    const hosted = { projectRoot: tmp, _runnerOptions: { hosted: true } };
    const s = await sql(hosted);
    const drop = s.find((c) => c.name.startsWith('sql:drop-column:'));
    assert.ok(drop && drop.severity === 'error' && drop.file === PRISMA_DOC && drop.line === 10);
    assert.strictEqual(s.filter((c) => c.name === 'sql:historical-destructive').length, 0);
    const d = await di(hosted);
    assert.ok(d.some((c) => c.name === 'data:migration-truncate:drizzle/0001_wipe.sql' && c.severity === 'error' && c.file));
    assert.strictEqual(d.filter((c) => c.name === 'data:migration-historical-destructive').length, 0);
    // control: the same tree without the hosted flag is the advisory whole-repo case
    assert.strictEqual(errors(await sql({ projectRoot: tmp })).length, 0);
  });

  it('QUIET (whole repo): dataIntegrity groups applied TRUNCATE / DROP TABLE into one info note; FIRE (diff): error each', async () => {
    plant('drizzle.config.ts', 'export default {};\n');
    plant('drizzle/0001_wipe.sql', 'TRUNCATE TABLE users;\n');
    plant('drizzle/0002_drop.sql', 'DROP TABLE users;\n');
    const whole = await di({ projectRoot: tmp });
    assert.deepStrictEqual(errors(whole).filter((c) => c.name.startsWith('data:migration-')), []);
    const note = whole.filter((c) => c.name === 'data:migration-historical-destructive');
    assert.strictEqual(note.length, 1);
    assert.strictEqual(note[0].severity, 'info');
    assert.match(note[0].message, /^2 historical migration/);
    const diff = await di(diffConfig(tmp));
    assert.strictEqual(names(diff, 'data:migration-truncate').length, 1);
    assert.strictEqual(names(diff, 'data:migration-drop').length, 1);
  });
});
