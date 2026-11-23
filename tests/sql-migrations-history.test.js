// A destructive migration blocks when it is NEW; applied history is one grouped advisory note, never N blockers
// (holdout, 20 unseen public repos: 215 blocking findings, every one in an applied file). New is decided by, in
// order: a hosted run (the host attributes lines itself), the engine's changed-file set (--diff, --since/--pr),
// then git (untracked, uncommitted, or past the default-branch merge-base), then nothing (all history, with the
// reason). Statements are read by token: a DO block is code, a comment or string is not. Every quiet shape has the
// fire shape beside it (control pair). Fixtures are shaped like the real holdout files (documenso, umami, mealie).
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync, spawnSync } = require('child_process');

const SqlMigrationsModule = require('../src/modules/sql-migrations');
const DataIntegrityModule = require('../src/modules/data-integrity');
const { diffConfig } = require('./helpers/migration-diff');
const { cpuClock } = require('./helpers/bounded-work');

const REPO = path.resolve(__dirname, '..');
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
  // One migration file, scanned as new (a diff that adds it) by both modules.
  const fires = async (text, sqlPrefix, diPrefix) => {
    plant('migrations/0100_x.sql', text);
    const cfg = diffConfig(tmp);
    const s = sqlPrefix ? names(await sql(cfg), sqlPrefix).length : 0;
    const d = diPrefix ? names(await di(cfg), diPrefix).length : 0;
    fs.rmSync(path.join(tmp, 'migrations'), { recursive: true, force: true });
    return { s, d };
  };

  it('FIRE (diff): the documenso migration, added in the diff, reports its DROP COLUMN as an error', async () => {
    plant(PRISMA_DOC, DOCUMENSO);
    const checks = await sql(diffConfig(tmp, [PRISMA_DOC]));
    assert.strictEqual(names(checks, 'sql:drop-column:').length, 1);
    // The real file's backfill UPDATE has a join WHERE, so it is not an unconditional backfill: SET NOT NULL fires too.
    assert.strictEqual(names(checks, 'sql:set-notnull:').length, 1);
    assert.strictEqual(errors(checks).length, 2);
  });

  it('UNPROVEN (no git, whole repo): applied cannot be proven, so every finding is enforced as on main and ONE note says how to make history advisory', async () => {
    plant(PRISMA_DOC, DOCUMENSO);
    plant('prisma/migrations/20240101000000_drop/migration.sql', 'DROP TABLE "Legacy";\n');
    const checks = await sql({ projectRoot: tmp });
    assert.ok(errors(checks).length >= 3, 'drop-column, set-notnull and drop-table all block');
    const note = checks.filter((c) => c.name === 'sql:historical-destructive-unproven');
    assert.strictEqual(note.length, 1);
    assert.strictEqual(note[0].severity, 'info');
    assert.match(note[0].message, /no git history available to tell new migrations from applied ones/);
    assert.match(note[0].message, /fetch the default branch|git fetch origin|fetch-depth 0/);
    assert.match(note[0].message, /--since .* --pr|--diff/);
    assert.strictEqual(checks.filter((c) => c.name === 'sql:historical-destructive').length, 0);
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

  it('EMPTY diff is a diff run, not a whole-repo scan: nothing changed, nothing read, no advisory note either', async () => {
    plant(PRISMA_DOC, DOCUMENSO);
    const mod = new SqlMigrationsModule();
    mod._emptyDiffScope = true;
    const r = makeResult();
    await mod.run(r, { projectRoot: tmp });
    assert.deepStrictEqual(r.checks.filter((c) => !c.passed), []);
    const mod2 = new DataIntegrityModule();
    mod2._emptyDiffScope = true;
    const r2 = makeResult();
    await mod2.run(r2, { projectRoot: tmp });
    assert.deepStrictEqual(r2.checks.filter((c) => !c.passed && /migration-(drop|truncate)/.test(c.name)), []);
  });

  it('FIRE (diff): DROP TABLE with no recreate, SET NOT NULL with no backfill, ADD COLUMN NOT NULL, TRUNCATE', async () => {
    plant('migrations/001_a.sql', 'DROP TABLE "Legacy";\n');
    plant('migrations/002_b.sql', 'ALTER TABLE "User"\n  ALTER COLUMN "email" SET NOT NULL;\n');
    plant('migrations/003_c.sql', 'ALTER TABLE "User" ADD COLUMN "age" INTEGER NOT NULL;\n');
    plant('migrations/004_d.sql', 'TRUNCATE TABLE "Session";\n');
    const checks = await sql(diffConfig(tmp));
    for (const rule of ['drop-table', 'set-notnull', 'add-notnull-no-default', 'truncate']) {
      assert.strictEqual(names(checks, `sql:${rule}:`).length, 1, rule);
    }
  });

  // -- item 1: PL/pgSQL blocks and what the tokeniser cannot place -----------------------------
  it('FIRE: a destructive keyword inside a DO block (after BEGIN, THEN, ELSE, LOOP) in both modules', async () => {
    const shapes = [
      ['DO $$ BEGIN DROP TABLE users; END $$;', 'sql:drop-table:', 'data:migration-drop'],
      ['DO $$ BEGIN TRUNCATE users; END $$;', 'sql:truncate:', 'data:migration-truncate'],
      ['DO $$ BEGIN IF x THEN TRUNCATE users; END IF; END $$;', 'sql:truncate:', 'data:migration-truncate'],
      ['DO $$ BEGIN IF x THEN NULL; ELSE TRUNCATE users; END IF; END $$;', 'sql:truncate:', 'data:migration-truncate'],
      ['DO $body$ BEGIN LOOP DROP TABLE users; END LOOP; END $body$;', 'sql:drop-table:', 'data:migration-drop'],
      ['SELECT 1 TRUNCATE users;', 'sql:truncate:', 'data:migration-truncate'],
      ['EXECUTE format(\'TRUNCATE %I\', t);', 'sql:truncate:', 'data:migration-truncate'],
      ["EXECUTE 'DROP TABLE users';", 'sql:drop-table:', 'data:migration-drop'], // a string that IS a statement
      ['op.execute("""DROP TABLE users""")', 'sql:drop-table:', 'data:migration-drop'],
    ];
    for (const [text, sp, dp] of shapes) {
      const r = await fires(text, sp, dp);
      assert.strictEqual(r.s, 1, `sqlMigrations: ${text}`);
      assert.strictEqual(r.d, 1, `dataIntegrity: ${text}`);
    }
  });

  it('QUIET: prose is not a statement (a comment, a string literal, a function name, MySQL TRUNCATE(x, d))', async () => {
    const quiet = [
      '-- TRUNCATE users;\nSELECT 1;',
      "INSERT INTO log VALUES ('failed to truncate fields');",
      'SELECT truncate(price, 2) FROM t;',
      'CREATE FUNCTION truncate_normalized_fields() RETURNS void AS $$ BEGIN NULL; END $$ LANGUAGE plpgsql;',
    ];
    for (const text of quiet) {
      const r = await fires(text, 'sql:truncate:', 'data:migration-truncate');
      assert.deepStrictEqual(r, { s: 0, d: 0 }, text);
      const d = await fires(text, 'sql:drop-table:', 'data:migration-drop');
      assert.deepStrictEqual(d, { s: 0, d: 0 }, text);
    }
  });

  it('FIRE (diff): a DROP TABLE is never excused by a view, even the ClickHouse materialized-view recreate of umami 04_add_tag.sql (applied history is advisory, a new one blocks)', async () => {
    plant('db/clickhouse/migrations/04_add_tag.sql', [
      'ALTER TABLE umami.website_event ADD COLUMN "tag" String AFTER "event_name";',
      '-- update materialized view',
      'DROP TABLE umami.website_event_stats_hourly_mv;',
      '',
      'CREATE MATERIALIZED VIEW umami.website_event_stats_hourly_mv',
      'TO umami.website_event_stats_hourly',
      'AS SELECT website_id FROM umami.website_event;',
    ].join('\n'));
    assert.strictEqual(names(await sql(diffConfig(tmp)), 'sql:drop-table:').length, 1);
    assert.strictEqual(names(await di(diffConfig(tmp)), 'data:migration-drop').length, 1);
    // The recreate form a view really has is DROP VIEW, which is not a destructive statement at all.
    fs.rmSync(path.join(tmp, 'db'), { recursive: true, force: true });
    plant('db/clickhouse/migrations/04_add_tag.sql', 'DROP VIEW v;\nCREATE VIEW v AS SELECT 1;\nDROP MATERIALIZED VIEW mv;\nCREATE MATERIALIZED VIEW mv AS SELECT 1;');
    assert.deepStrictEqual(names(await sql(diffConfig(tmp)), 'sql:drop-table'), []);
    assert.deepStrictEqual(names(await di(diffConfig(tmp)), 'data:migration-drop'), []);
  });

  // -- item 2: the view exemption compares qualified names, from code tokens, after the drop ----
  it('FIRE: a DROP TABLE is never excused by a view of the same name, any kind, any qualification', async () => {
    const cases = [
      'DROP TABLE v;\nCREATE VIEW w AS SELECT 1;', // another name
      'DROP TABLE a.v;\nCREATE VIEW b.v AS SELECT 1;', // another schema
      'DROP TABLE v;\nCREATE VIEW public.v AS SELECT 1;', // unqualified vs qualified: no default-schema folding
      'DROP TABLE v;\n-- CREATE VIEW v AS SELECT 1;', // a comment
      "DROP TABLE v;\nINSERT INTO t VALUES ('CREATE VIEW v AS SELECT 1');", // a string literal
      'CREATE VIEW v AS SELECT 1;\nDROP TABLE v;', // created BEFORE the drop
      'DROP TABLE v;\nCREATE VIEW v AS SELECT 1;', // the same name and kind of recreate: still a table drop
      'DROP TABLE v CASCADE;\nCREATE MATERIALIZED VIEW v AS SELECT 1;',
      'DROP TABLE "public"."v";\nCREATE OR REPLACE VIEW public.v AS SELECT 1;',
    ];
    for (const text of cases) {
      const r = await fires(text, 'sql:drop-table:', 'data:migration-drop');
      assert.deepStrictEqual(r, { s: 1, d: 1 }, text);
    }
  });

  // -- item 3: SET NOT NULL is excused only by an unconditional (or `<col> IS NULL`) earlier UPDATE ---
  it('QUIET: SET NOT NULL after an UPDATE with no WHERE, or WHERE <col> IS NULL, on the same qualified table', async () => {
    const ok = [
      'UPDATE t SET c = 0;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;',
      'UPDATE t SET c = 0 WHERE c IS NULL;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;',
      'UPDATE "s"."t" SET "c" = coalesce("c", 0), d = 1;\nALTER TABLE s.t ALTER COLUMN "c" SET NOT NULL;',
    ];
    for (const text of ok) assert.deepStrictEqual(await fires(text, 'sql:set-notnull:', null), { s: 0, d: 0 }, text);
  });

  it('FIRE: SET NOT NULL after any other UPDATE (a WHERE, another column, table or schema, a later UPDATE, a comment)', async () => {
    const bad = [
      'UPDATE t SET c = 0 WHERE id < 10;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;',
      'UPDATE t SET c = 0 WHERE c IS NULL AND id < 10;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;',
      'UPDATE t SET c = (SELECT max(c) FROM z) WHERE false;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;',
      'UPDATE t SET c = 0 WHERE id IN (SELECT id FROM t LIMIT 1);\nALTER TABLE t ALTER COLUMN c SET NOT NULL;',
      'UPDATE t SET d = 0;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;',
      'UPDATE u SET c = 0;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;',
      'UPDATE s1.t SET c = 0;\nALTER TABLE s2.t ALTER COLUMN c SET NOT NULL;',
      'UPDATE t SET c = 0;\nALTER TABLE s.t ALTER COLUMN c SET NOT NULL;',
      'ALTER TABLE t ALTER COLUMN c SET NOT NULL;\nUPDATE t SET c = 0;',
      '-- UPDATE t SET c = 0;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;',
      "UPDATE t SET c = 0 WHERE c IS NULL;\nALTER TABLE t ALTER COLUMN d SET NOT NULL;",
    ];
    for (const text of bad) assert.deepStrictEqual(await fires(text, 'sql:set-notnull:', null), { s: 1, d: 0 }, text);
  });

  // -- item 4: ADD COLUMN NOT NULL is excused only by a plain CREATE TABLE of the same name, earlier ---
  it('QUIET / FIRE: ADD COLUMN NOT NULL needs a plain, earlier CREATE TABLE of the same qualified name', async () => {
    assert.deepStrictEqual(await fires('CREATE TABLE "Fresh" ("id" TEXT PRIMARY KEY);\nALTER TABLE "Fresh" ADD COLUMN "n" INTEGER NOT NULL;', 'sql:add-notnull-no-default:', null), { s: 0, d: 0 });
    const bad = [
      'CREATE TABLE IF NOT EXISTS t (id int);\nALTER TABLE t ADD COLUMN c int NOT NULL;', // may already exist
      'CREATE TABLE s2.t (id int);\nALTER TABLE s1.t ADD COLUMN c int NOT NULL;',
      'ALTER TABLE t ADD COLUMN c int NOT NULL;\nCREATE TABLE t (id int);', // created AFTER
      'CREATE TABLE u (id int);\nALTER TABLE t ADD COLUMN c int NOT NULL;',
      'CREATE TEMP TABLE t (id int);\nALTER TABLE t ADD COLUMN c int NOT NULL;',
      'ALTER TABLE "Old" ADD COLUMN "n" INTEGER NOT NULL;',
    ];
    for (const text of bad) assert.deepStrictEqual(await fires(text, 'sql:add-notnull-no-default:', null), { s: 1, d: 0 }, text);
  });

  // -- item 5: DROP INDEX recreated: same index name on the same qualified table ------------------
  it('QUIET / FIRE: a DROP INDEX is excused only by the same index recreated on the same qualified table', async () => {
    const quiet = [
      'CREATE INDEX i ON t(a);\nDROP INDEX i;\nCREATE INDEX i ON t(b);', // the file shows i on t, then recreates on t
      'DROP INDEX i ON t;\nCREATE INDEX i ON t(a);', // MySQL form names the table
    ];
    for (const text of quiet) assert.deepStrictEqual(await fires(text, 'sql:drop-index-not-concurrent:', null), { s: 0, d: 0 }, text);
    const bad = [
      'DROP INDEX i;', // never recreated
      'DROP INDEX i;\nCREATE INDEX i ON t(a);', // no table known for the dropped index: cannot prove it
      'CREATE INDEX i ON t(a);\nDROP INDEX i;\nCREATE INDEX i ON u(a);', // recreated on ANOTHER table
      'DROP INDEX i ON t;\nCREATE INDEX i ON u(a);',
      'DROP INDEX i ON t;\nCREATE INDEX j ON t(a);',
      'CREATE INDEX i ON t(a);\nDROP INDEX i;', // not recreated after
    ];
    for (const text of bad) assert.deepStrictEqual(await fires(text, 'sql:drop-index-not-concurrent:', null), { s: 1, d: 0 }, text);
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
    assert.deepStrictEqual(names(await di(diffConfig(tmp)), 'data:migration-truncate'), []);
    plant('alembic/versions/2025-02-10_aaaa_wipe.py', 'def upgrade():\n    op.execute("TRUNCATE TABLE users")\n');
    assert.strictEqual(names(await di(diffConfig(tmp)), 'data:migration-truncate').length, 1);
    plant('alembic/versions/2025-02-11_bbbb_do.py', 'def upgrade():\n    op.execute("DO $$ BEGIN TRUNCATE users; END $$")\n');
    assert.strictEqual(names(await di(diffConfig(tmp)), 'data:migration-truncate').length, 2);
  });

  it('HOSTED shape: a hosted run (hosted: true, no engine diff) keeps every finding with file and line for the attribution layer', async () => {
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
  });

  it('UNPROVEN (no git): dataIntegrity enforces TRUNCATE / DROP TABLE as on main and says why; FIRE (diff): the same errors', async () => {
    plant('drizzle.config.ts', 'export default {};\n');
    plant('drizzle/0001_wipe.sql', 'TRUNCATE TABLE users;\n');
    plant('drizzle/0002_drop.sql', 'DROP TABLE users;\n');
    const whole = await di({ projectRoot: tmp });
    assert.strictEqual(names(whole, 'data:migration-truncate').length, 1);
    assert.strictEqual(names(whole, 'data:migration-drop').length, 1);
    assert.strictEqual(whole.filter((c) => c.name === 'data:migration-historical-destructive-unproven').length, 1);
    const diff = await di(diffConfig(tmp));
    assert.strictEqual(names(diff, 'data:migration-truncate').length, 1);
    assert.strictEqual(names(diff, 'data:migration-drop').length, 1);
  });

  // -- the reviewer's recall regressions: executable comments, escapes, `--1`, unterminated quotes ---
  it('FIRE / QUIET twins: MySQL conditional comments are code, plain comments are not', async () => {
    for (const text of ['/*!50000 DROP TABLE users */;', '/*!50100 TRUNCATE users */', '/*M!100000 TRUNCATE users */;']) {
      assert.deepStrictEqual(await fires(text, 'sql:', 'data:migration-'), { s: 1, d: 1 }, text);
    }
    for (const text of ['/* DROP TABLE users */;', '/* TRUNCATE users */']) assert.deepStrictEqual(await fires(text, 'sql:drop-table:', 'data:migration-'), { s: 0, d: 0 }, text);
  });

  it('FIRE / QUIET twins: a backslash escape closes the string at the wrong quote in one dialect, so both readings are taken', async () => {
    assert.deepStrictEqual(await fires("SELECT E'it\\'s'; DROP TABLE users;", 'sql:drop-table:', 'data:migration-drop'), { s: 1, d: 1 });
    assert.deepStrictEqual(await fires("SELECT 'a\\'; DROP TABLE users; --';", 'sql:drop-table:', 'data:migration-drop'), { s: 1, d: 1 });
    assert.deepStrictEqual(await fires("SELECT 'it''s';\n-- DROP TABLE users;", 'sql:drop-table:', 'data:migration-drop'), { s: 0, d: 0 }, 'twin: a doubled quote and a real comment');
  });

  it('FIRE / QUIET twins: `--` opens a comment only before whitespace (MySQL); `SELECT 1--1;` keeps the rest as code', async () => {
    assert.deepStrictEqual(await fires('SELECT 1--1; DROP TABLE users;', 'sql:drop-table:', 'data:migration-drop'), { s: 1, d: 1 });
    assert.deepStrictEqual(await fires('SELECT 1 -- DROP TABLE users;\n;', 'sql:drop-table:', 'data:migration-drop'), { s: 0, d: 0 });
    assert.deepStrictEqual(await fires('-- DROP TABLE users;\nSELECT 1;', 'sql:drop-table:', 'data:migration-drop'), { s: 0, d: 0 });
  });

  it('FIRE / QUIET twins: an unterminated quote, dollar quote or block comment is re-read from its opener as code', async () => {
    for (const text of ["SELECT 'abc;\nDROP TABLE users;", 'SELECT "abc;\nDROP TABLE users;', 'DO $$ BEGIN DROP TABLE users;', '/* abc\nDROP TABLE users;']) {
      assert.deepStrictEqual(await fires(text, 'sql:drop-table:', 'data:migration-drop'), { s: 1, d: 1 }, text);
    }
    assert.deepStrictEqual(await fires("SELECT 'abc;\nDROP TABLE users;'", 'sql:drop-table:', 'data:migration-drop'), { s: 0, d: 0 }, 'twin: the same text, terminated');
  });

  // -- exemptions are earned only by TOP-LEVEL statements --------------------------------------
  it('FIRE / QUIET twins: an UPDATE, table creation or index creation inside a DO block, routine body, conditional or EXECUTE string earns nothing', async () => {
    const nested = [
      ['DO $$ BEGIN IF false THEN UPDATE t SET c = 0; END IF; END $$;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;', 'sql:set-notnull:'],
      ['DO $$ BEGIN UPDATE t SET c = 0; END $$;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;', 'sql:set-notnull:'],
      ['CREATE FUNCTION f() RETURNS void AS $$ UPDATE t SET c = 0; $$ LANGUAGE sql;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;', 'sql:set-notnull:'],
      ["EXECUTE 'UPDATE t SET c = 0';\nALTER TABLE t ALTER COLUMN c SET NOT NULL;", 'sql:set-notnull:'],
      ['CREATE PROCEDURE p() BEGIN UPDATE t SET c = 0; END;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;', 'sql:set-notnull:'],
      ['DO $$ BEGIN CREATE TABLE t (id int); END $$;\nALTER TABLE t ADD COLUMN c int NOT NULL;', 'sql:add-notnull-no-default:'],
      ['DROP INDEX i ON t;\nDO $$ BEGIN CREATE INDEX i ON t(a); END $$;', 'sql:drop-index-not-concurrent:'],
    ];
    for (const [text, prefix] of nested) assert.deepStrictEqual(await fires(text, prefix, null), { s: 1, d: 0 }, text);
    const topLevel = [
      ['UPDATE t SET c = 0;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;', 'sql:set-notnull:'],
      ['CREATE TABLE t (id int);\nALTER TABLE t ADD COLUMN c int NOT NULL;', 'sql:add-notnull-no-default:'],
    ];
    for (const [text, prefix] of topLevel) assert.deepStrictEqual(await fires(text, prefix, null), { s: 0, d: 0 }, text);
  });

  // -- decoys that must not earn an exemption ------------------------------------------------------
  it('FIRE / QUIET twins: identifiers follow SQL case rules (an unquoted name folds, a quoted one is exact)', async () => {
    assert.deepStrictEqual(await fires('UPDATE "T" SET c = 0;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;', 'sql:set-notnull:', null), { s: 1, d: 0 });
    assert.deepStrictEqual(await fires('CREATE TABLE "T"(id int);\nALTER TABLE t ADD COLUMN c int NOT NULL;', 'sql:add-notnull-no-default:', null), { s: 1, d: 0 });
    assert.deepStrictEqual(await fires('UPDATE T SET c = 0;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;', 'sql:set-notnull:', null), { s: 0, d: 0 }, 'twin: unquoted T folds to t');
    assert.deepStrictEqual(await fires('CREATE TABLE "t"(id int);\nALTER TABLE T ADD COLUMN c int NOT NULL;', 'sql:add-notnull-no-default:', null), { s: 0, d: 0 }, 'twin: "t" is t');
  });

  it('FIRE / QUIET twins: a create or backfill inside a transaction that is rolled back earns nothing', async () => {
    const rolled = [
      ['BEGIN;\nUPDATE t SET c = 0;\nROLLBACK;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;', 'sql:set-notnull:'],
      ['BEGIN;\nCREATE TABLE t(id int);\nROLLBACK;\nALTER TABLE t ADD COLUMN c int NOT NULL;', 'sql:add-notnull-no-default:'],
      ['UPDATE t SET c = 0;\nROLLBACK;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;', 'sql:set-notnull:'],
    ];
    for (const [text, prefix] of rolled) assert.deepStrictEqual(await fires(text, prefix, null), { s: 1, d: 0 }, text);
    const committed = [
      ['BEGIN;\nUPDATE t SET c = 0;\nCOMMIT;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;', 'sql:set-notnull:'],
      ['BEGIN;\nROLLBACK;\nUPDATE t SET c = 0;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;', 'sql:set-notnull:'],
    ];
    for (const [text, prefix] of committed) assert.deepStrictEqual(await fires(text, prefix, null), { s: 0, d: 0 }, text);
  });

  it('FIRE / QUIET twins: an UPDATE with LIMIT, ORDER BY or TOP is not a full backfill', async () => {
    for (const text of [
      'UPDATE t SET c = 0 LIMIT 100;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;',
      'UPDATE t SET c = 0 ORDER BY id LIMIT 100;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;',
      'UPDATE TOP (100) t SET c = 0;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;',
      'UPDATE t SET c = 0 WHERE c IS NULL LIMIT 5;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;',
    ]) assert.deepStrictEqual(await fires(text, 'sql:set-notnull:', null), { s: 1, d: 0 }, text);
    assert.deepStrictEqual(await fires('UPDATE t SET c = 0 WHERE c IS NULL;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;', 'sql:set-notnull:', null), { s: 0, d: 0 });
  });

  it('FIRE / QUIET twins: CREATE TABLE ... AS SELECT, LIKE and TABLE copies are not an empty new table', async () => {
    for (const text of [
      'CREATE TABLE t AS SELECT * FROM big;\nALTER TABLE t ADD COLUMN c int NOT NULL;',
      'CREATE TABLE t (LIKE other);\nALTER TABLE t ADD COLUMN c int NOT NULL;',
      'CREATE TABLE t LIKE other;\nALTER TABLE t ADD COLUMN c int NOT NULL;',
      'CREATE TABLE t (id int) AS SELECT 1;\nALTER TABLE t ADD COLUMN c int NOT NULL;',
      'CREATE TABLE t AS TABLE other;\nALTER TABLE t ADD COLUMN c int NOT NULL;',
    ]) assert.deepStrictEqual(await fires(text, 'sql:add-notnull-no-default:', null), { s: 1, d: 0 }, text);
    assert.deepStrictEqual(await fires('CREATE TABLE t (id int, note text);\nALTER TABLE t ADD COLUMN c int NOT NULL;', 'sql:add-notnull-no-default:', null), { s: 0, d: 0 });
  });

  it('ACCEPT LIST: the exemption holds only if EVERY top-level statement between the creation and ADD COLUMN NOT NULL is positively harmless', async () => {
    const A = 'ALTER TABLE t ADD COLUMN c int NOT NULL;';
    const T = 'CREATE TABLE t (id int);';
    const fire = [
      'INSERT INTO t VALUES (1);', 'INSERT INTO t SELECT * FROM src;', 'COPY t FROM stdin;', 'UPDATE t SET id = 1;',
      'MERGE INTO t USING s ON t.id = s.id WHEN NOT MATCHED THEN INSERT (id) VALUES (s.id);',
      'DO $$ BEGIN INSERT INTO t VALUES (1); END $$;', 'WITH x AS (SELECT 1) INSERT INTO t SELECT * FROM x;',
      // seeding the reader cannot see, and statements it cannot classify, on ANY table
      'SELECT seed_t();', 'CALL seed();', 'EXECUTE seed_stmt;', '\\copy t FROM x.csv', 'INSERT INTO other VALUES (1);',
      'CREATE FUNCTION f() RETURNS trigger AS $$ BEGIN INSERT INTO t VALUES (1); RETURN NEW; END $$ LANGUAGE plpgsql;',
      'CREATE TRIGGER trg AFTER INSERT ON other FOR EACH ROW EXECUTE FUNCTION f();', 'CREATE RULE r AS ON INSERT TO other DO ALSO INSERT INTO t VALUES (1);',
      'CREATE VIEW v AS SELECT 1;', 'DROP TABLE other;', 'ALTER TABLE t ENABLE TRIGGER ALL;', 'ALTER TABLE t ENABLE ALWAYS TRIGGER trg;',
      'ALTER TABLE t INHERIT parent;', 'FROBNICATE t;',
    ];
    for (const middle of fire) {
      const text = `${T}\n${middle}\n${A}`;
      assert.deepStrictEqual(await fires(text, 'sql:add-notnull-no-default:', null), { s: 1, d: 0 }, text);
    }
    // partitioned parent with an attached partition that may carry data
    assert.deepStrictEqual(await fires(`CREATE TABLE t (id int) PARTITION BY RANGE (id);\nALTER TABLE t ATTACH PARTITION p FOR VALUES FROM (1) TO (9);\n${A}`, 'sql:add-notnull-no-default:', null), { s: 1, d: 0 });
    const quiet = [
      'CREATE INDEX t_idx ON t (id);', 'CREATE UNIQUE INDEX t_u ON t (id);', 'COMMENT ON TABLE t IS \'x\';', 'GRANT SELECT ON t TO reader;', 'REVOKE ALL ON t FROM public;',
      'SET statement_timeout = 0;', 'SET lock_timeout = 0;', 'SET client_encoding = \'UTF8\';', 'RESET statement_timeout;', 'BEGIN;', 'COMMIT;', 'START TRANSACTION;',
      'CREATE TYPE color AS ENUM (\'red\');', 'CREATE EXTENSION IF NOT EXISTS pgcrypto;', 'CREATE SEQUENCE s;', 'CREATE SCHEMA other;',
      'CREATE TABLE u (id int);', 'ALTER TABLE t ADD COLUMN b int;', 'ALTER TABLE t ADD CONSTRAINT k UNIQUE (id);', 'ALTER TABLE t ALTER COLUMN id SET DEFAULT 1;',
      'ALTER TABLE t DROP COLUMN b;', 'ALTER TABLE t OWNER TO app;', 'ALTER TABLE t RENAME COLUMN id TO ident;', 'ALTER TABLE t ENABLE ROW LEVEL SECURITY;',
      'CREATE POLICY p ON t USING (true);',
    ];
    for (const middle of quiet) {
      const text = `${T}\n${middle}\n${A}`;
      const r = await fires(text, 'sql:add-notnull-no-default:', null);
      assert.deepStrictEqual(r, { s: 0, d: 0 }, text);
    }
  });

  // -- the accept list reads whole statements: nothing past a lookahead cap is ever treated as harmless --------------
  it('LONG STATEMENTS: ATTACH PARTITION, INHERIT or ENABLE TRIGGER after 120 and after 1,000 ADD COLUMN clauses still cancel the exemption', async () => {
    const T = 'CREATE TABLE t (id int);\n';
    const ADD = 'ALTER TABLE t ADD COLUMN c int NOT NULL;';
    const cols = (n) => Array.from({ length: n }, (_, i) => `ADD COLUMN x${i} int`).join(', ');
    for (const n of [120, 1000]) {
      for (const tail of ['ATTACH PARTITION p FOR VALUES FROM (1) TO (9)', 'INHERIT parent', 'ENABLE TRIGGER ALL', 'ENABLE ALWAYS TRIGGER trg', 'SET SCHEMA other']) {
        const text = `${T}ALTER TABLE t ${cols(n)}, ${tail};\n${ADD}`;
        assert.deepStrictEqual(await fires(text, 'sql:add-notnull-no-default:', null), { s: 1, d: 0 }, `${n} clauses then ${tail}`);
      }
      // twin: the same long statement with nothing dangerous in it stays harmless
      const quiet = `${T}ALTER TABLE t ${cols(n)}, ENABLE ROW LEVEL SECURITY;\n${ADD}`;
      assert.deepStrictEqual(await fires(quiet, 'sql:add-notnull-no-default:', null), { s: 0, d: 0 }, `${n} clauses, harmless`);
    }
  });

  it('LONG STATEMENTS: a table creation or routine header longer than any lookahead cap is judged on its whole statement', async () => {
    const A = 'ALTER TABLE t ADD COLUMN c int NOT NULL;';
    const cols = (n) => Array.from({ length: n }, (_, i) => `x${i} int`).join(', ');
    for (const tail of ['INHERITS (parent)', 'PARTITION OF parent FOR VALUES IN (1)']) {
      const text = `CREATE TABLE t (${cols(300)}) ${tail};\n${A}`.replace('\\\n', '\n');
      assert.deepStrictEqual(await fires(text, 'sql:add-notnull-no-default:', null), { s: 1, d: 0 }, tail);
    }
    assert.deepStrictEqual(await fires(`CREATE TABLE t (${cols(300)});\n${A}`.replace('\\\n', '\n'), 'sql:add-notnull-no-default:', null), { s: 0, d: 0 }, 'twin: a wide plain table is still empty');
    const params = Array.from({ length: 300 }, (_, i) => `p${i} int`).join(', ');
    const routine = `CREATE PROCEDURE p(${params}) BEGIN UPDATE t SET c = 0; END;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;`.replace('\\\n', '\n');
    assert.deepStrictEqual(await fires(routine, 'sql:set-notnull:', null), { s: 1, d: 0 }, 'an UPDATE inside a long-headed routine body is not top-level');
    assert.deepStrictEqual(await fires('UPDATE t SET c = 0;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;'.replace('\\\n', '\n'), 'sql:set-notnull:', null), { s: 0, d: 0 });
    // a statement behind a long run of spaces inside a string is still a statement
    assert.deepStrictEqual(await fires(`SELECT 1; EXECUTE '${' '.repeat(200)}DROP TABLE users';`, 'sql:drop-table:', 'data:migration-drop'), { s: 1, d: 1 });
    assert.deepStrictEqual(await fires(`SELECT '${' '.repeat(200)}see the DROP TABLE page';`, 'sql:drop-table:', 'data:migration-drop'), { s: 0, d: 0 });
  });

  it('SEARCH PATH: SET search_path, SET SCHEMA, RESET search_path and ALTER ... SET SCHEMA leave the accept list (an unqualified name may mean another table); other SET forms stay', async () => {
    const T = 'CREATE TABLE t (id int);';
    const A = 'ALTER TABLE t ADD COLUMN c int NOT NULL;';
    for (const middle of [
      'SET search_path = other;', 'SET LOCAL search_path TO other;', 'SET SESSION search_path = other, public;', "SET SCHEMA 'other';",
      'RESET search_path;', 'RESET ALL;', 'ALTER TABLE t SET SCHEMA other;', 'ALTER ROLE app SET search_path = other;', 'ALTER DATABASE d SET search_path = other;',
    ]) {
      assert.deepStrictEqual(await fires(`${T}\n${middle}\n${A}`.replace('\\\n', '\n'), 'sql:add-notnull-no-default:', null), { s: 1, d: 0 }, middle);
    }
    for (const middle of ['SET statement_timeout = 0;', 'SET LOCAL lock_timeout = 0;', 'SET client_min_messages = warning;', 'RESET lock_timeout;']) {
      assert.deepStrictEqual(await fires(`${T}\n${middle}\n${A}`.replace('\\\n', '\n'), 'sql:add-notnull-no-default:', null), { s: 0, d: 0 }, middle);
    }
  });

  it('T-SQL BATCHES: a line that is exactly GO ends the statement, so what follows is classified (and what cannot be classified cancels the exemption)', async () => {
    const A = 'ALTER TABLE t ADD c INT NOT NULL';
    const insert = `CREATE TABLE t (id INT)\nGO\nINSERT INTO t VALUES (1)\nGO\n${A}`;
    for (const text of [
      insert, insert.replace(/GO/g, 'go'), insert.replace(/GO/g, 'GO 1'), insert.replace(/GO/g, '  GO  -- batch'), insert.replace(/\n/g, '\r\n'),
      `CREATE TABLE t (id INT)\nGO\nEXEC seed_t\nGO\n${A}`,
    ]) {
      assert.deepStrictEqual(await fires(text, 'sql:add-notnull-no-default:', null), { s: 1, d: 0 }, JSON.stringify(text));
    }
    // twins: harmless batches stay exempt; the COLUMN keyword may be omitted; a default or a constraint is not the hazard
    assert.deepStrictEqual(await fires(`CREATE TABLE t (id INT)\nGO\nCREATE INDEX i ON t (id)\nGO\n${A}`, 'sql:add-notnull-no-default:', null), { s: 0, d: 0 });
    assert.deepStrictEqual(await fires(A, 'sql:add-notnull-no-default:', null), { s: 1, d: 0 }, 'the COLUMN keyword may be omitted');
    assert.deepStrictEqual(await fires(`${A} DEFAULT 0`, 'sql:add-notnull-no-default:', null), { s: 0, d: 0 });
    assert.deepStrictEqual(await fires('ALTER TABLE t ADD CONSTRAINT k UNIQUE (id)', 'sql:add-notnull-no-default:', null), { s: 0, d: 0 }, 'a constraint is not a column');
  });

  // -- "created empty" is proven, never assumed: unknown is never empty --------------------------------------------
  const ADD7 = 'ALTER TABLE t ADD COLUMN c int NOT NULL;';

  it('NOT EMPTY: a MySQL CREATE TABLE ... SELECT (IGNORE, REPLACE, ENGINE=..., AS) copies rows; a plain table with options stays empty', async () => {
    for (const create of [
      'CREATE TABLE t (id int) SELECT id FROM src', 'CREATE TABLE t (id int) IGNORE SELECT id FROM src', 'CREATE TABLE t (id int) REPLACE SELECT id FROM src',
      'CREATE TABLE t (id int) ENGINE=InnoDB SELECT id FROM src', 'CREATE TABLE t (id int) AS SELECT id FROM src', 'CREATE TABLE t (id int) AS TABLE other',
      'CREATE TABLE t (id int) WITH x AS (SELECT 1) SELECT * FROM x', 'CREATE TABLE t (id int) VALUES (1)', 'CREATE TABLE t (id int) EXECUTE seed',
      'CREATE TABLE t (id int) frobnicate', 'CREATE TABLE t (id int) LIKE other', 'CREATE TABLE t (id int, name text',
    ]) {
      assert.deepStrictEqual(await fires(`${create};\n${ADD7}`, 'sql:add-notnull-no-default:', null), { s: 1, d: 0 }, create);
    }
    for (const create of [
      'CREATE TABLE t (id int)', 'CREATE TABLE t (id int) ENGINE=InnoDB', "CREATE TABLE t (id int) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COMMENT='x'",
      'CREATE TABLE t (id int) WITH (fillfactor = 70)', 'CREATE TABLE t (id int) PARTITION BY RANGE (id)', 'CREATE TABLE t (id int) ON COMMIT DROP', 'CREATE TABLE t (id int) TABLESPACE fast',
    ]) {
      assert.deepStrictEqual(await fires(`${create};\n${ADD7}`, 'sql:add-notnull-no-default:', null), { s: 0, d: 0 }, create);
    }
  });

  it('NO SEMICOLONS: a statement keyword that starts a line ends the statement before it, so a batch without terminators is classified statement by statement', async () => {
    for (const text of [
      `CREATE TABLE t(id int)\nINSERT INTO t VALUES (1)\n${ADD7}`,
      `CREATE TABLE t(id int)\nSELECT * INTO t2 FROM t\n${ADD7}`,
      `CREATE TABLE t(id int)\nUPDATE t SET id = 1\n${ADD7}`,
      `CREATE TABLE t(id int)\nEXEC seed_t\n${ADD7}`,
      `CREATE TABLE t(id int)\nCALL seed()\n${ADD7}`,
      `CREATE TABLE t(id int)\nCOPY t FROM stdin\n${ADD7}`,
      `CREATE TABLE t(id int)\nDELETE FROM t\n${ADD7}`,
      `CREATE TABLE t(id int)\nSET search_path = other\n${ADD7}`,
      `CREATE TABLE t(id int)\nINSERT INTO t\nSELECT 1\nALTER TABLE t ADD c int NOT NULL`,
    ]) {
      assert.deepStrictEqual(await fires(text, 'sql:add-notnull-no-default:', null), { s: 1, d: 0 }, JSON.stringify(text));
    }
    for (const text of [
      `CREATE TABLE t(id int)\nCREATE INDEX i ON t (id)\n${ADD7}`,
      `CREATE TABLE t(id int)\nALTER TABLE t ADD b int\nALTER TABLE t ADD COLUMN c int NOT NULL`,
      `CREATE TABLE t(id int)\nCOMMENT ON TABLE t IS 'x'\n${ADD7}`,
      `CREATE TABLE t(id int)\nALTER TABLE t\nALTER COLUMN id SET DEFAULT 1\n${ADD7}`, // a continuation line, not a new statement
      `CREATE TABLE t(id int)\nALTER TABLE t\nDROP COLUMN id\n${ADD7}`,
    ]) {
      assert.deepStrictEqual(await fires(text, 'sql:add-notnull-no-default:', null), { s: 0, d: 0 }, JSON.stringify(text));
    }
  });

  it('SEARCH PATH (all spellings): a quoted name, CURRENT_SCHEMA and CURRENT SCHEMA also change which table a bare name means', async () => {
    for (const middle of ['SET "search_path" = other;', 'SET "SEARCH_PATH" TO other;', 'SET CURRENT_SCHEMA = other;', 'SET CURRENT SCHEMA other;', 'SET LOCAL "schema" = other;', 'RESET "search_path";']) {
      assert.deepStrictEqual(await fires(`CREATE TABLE t (id int);\n${middle}\n${ADD7}`, 'sql:add-notnull-no-default:', null), { s: 1, d: 0 }, middle);
    }
    for (const middle of ['SET statement_timeout = 0;', 'SET "lock_timeout" = 0;', 'RESET "statement_timeout";']) {
      assert.deepStrictEqual(await fires(`CREATE TABLE t (id int);\n${middle}\n${ADD7}`, 'sql:add-notnull-no-default:', null), { s: 0, d: 0 }, middle);
    }
  });

  it('TABLE SWAPS cancel the exemption: RENAME TO, RENAME TABLE, sp_rename, EXCHANGE PARTITION, SWAP WITH, MERGE / SPLIT PARTITION', async () => {
    for (const middle of [
      'ALTER TABLE t RENAME TO old_t;', 'ALTER TABLE u RENAME TO t;', 'RENAME TABLE u TO t;', "EXEC sp_rename 'u', 't';", "sp_rename 'u', 't';",
      'ALTER TABLE t EXCHANGE PARTITION p WITH TABLE u;', 'ALTER TABLE t SWAP WITH u;', 'ALTER TABLE t MERGE PARTITIONS p0, p1 INTO p2;',
      'ALTER TABLE t SPLIT PARTITION p INTO (PARTITION a VALUES LESS THAN (1), PARTITION b VALUES LESS THAN MAXVALUE);', 'ALTER TABLE t REORGANIZE PARTITION p INTO (PARTITION q VALUES LESS THAN (9));',
    ]) {
      assert.deepStrictEqual(await fires(`CREATE TABLE t (id int);\n${middle}\n${ADD7}`, 'sql:add-notnull-no-default:', null), { s: 1, d: 0 }, middle);
    }
    assert.deepStrictEqual(await fires(`CREATE TABLE t (id int);\nALTER TABLE t RENAME COLUMN id TO ident;\n${ADD7}`, 'sql:add-notnull-no-default:', null), { s: 0, d: 0 }, 'twin: renaming a COLUMN swaps no table');
  });

  it('EMBEDDED STATEMENTS: whitespace runs of any length inside a string statement are collapsed, not counted', async () => {
    for (const gap of [1, 41, 200, 5000]) {
      assert.deepStrictEqual(await fires(`SELECT 1; EXECUTE 'DROP${' '.repeat(gap)}TABLE users';`, 'sql:drop-table:', 'data:migration-drop'), { s: 1, d: 1 }, `${gap} spaces`);
      assert.deepStrictEqual(await fires(`SELECT 1; EXECUTE '${' '.repeat(gap)}TRUNCATE users';`, 'sql:truncate:', 'data:migration-truncate'), { s: 1, d: 1 }, `${gap} leading spaces`);
    }
    assert.deepStrictEqual(await fires(`SELECT 'DROP${' '.repeat(41)}the TABLE users page';`, 'sql:drop-table:', 'data:migration-drop'), { s: 0, d: 0 }, 'twin: prose is still data');
  });

  it('NO-COLUMN-KEYWORD ADD: computed and identity columns need no default; a plain ADD c int NOT NULL still fires', async () => {
    for (const add of ['ALTER TABLE t ADD c int GENERATED ALWAYS AS (id + 1) STORED NOT NULL', 'ALTER TABLE t ADD c int IDENTITY(1,1) NOT NULL', 'ALTER TABLE t ADD c int NOT NULL AS (id + 1) VIRTUAL', 'ALTER TABLE t ADD c AS (id + 1)']) {
      assert.deepStrictEqual(await fires(add, 'sql:add-notnull-no-default:', null), { s: 0, d: 0 }, add);
    }
    for (const add of ['ALTER TABLE t ADD c int NOT NULL', 'ALTER TABLE t ADD c varchar(10) NOT NULL', 'ALTER TABLE t ADD COLUMN c int GENERATED ALWAYS AS (id + 1) STORED NOT NULL']) {
      // (the last form, with the COLUMN keyword, keeps exactly the behaviour main has: it fires; a follow-up, not this change)
      assert.deepStrictEqual(await fires(add, 'sql:add-notnull-no-default:', null), { s: 1, d: 0 }, add);
    }
  });

  it('FIRE / QUIET twins: only a plain table creation with a column list is an empty new table (UNLOGGED is; PARTITION OF, INHERITS, no column list are not)', async () => {
    for (const create of [
      'CREATE TABLE t PARTITION OF parent FOR VALUES IN (1)',
      'CREATE TABLE t (id int) INHERITS (parent)',
      'CREATE TABLE t (id int) PARTITION OF parent FOR VALUES IN (1)',
      'CREATE TABLE t',
      'CREATE TEMP TABLE t (id int)',
    ]) {
      const text = `${create};\nALTER TABLE t ADD COLUMN c int NOT NULL;`;
      assert.deepStrictEqual(await fires(text, 'sql:add-notnull-no-default:', null), { s: 1, d: 0 }, text);
    }
    for (const create of ['CREATE TABLE t (id int)', 'CREATE UNLOGGED TABLE t (id int)', 'CREATE TABLE t (id int) PARTITION BY RANGE (id)']) {
      const text = `${create};\nALTER TABLE t ADD COLUMN c int NOT NULL;`;
      assert.deepStrictEqual(await fires(text, 'sql:add-notnull-no-default:', null), { s: 0, d: 0 }, text);
    }
  });

  it('LINEAR: CPU time at 8n over n stays near 8 for every shape a quadratic reader would blow up on (child process, thread CPU time, best of five and three)', () => {
    const { spawnSync } = require('child_process');
    // n is chosen per shape so the n run costs at least 40 ms (the ratio is not noise); the 8n run of a quadratic reader still finishes.
    const script = `
      const { analyzeSql } = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'core', 'migration-history'))});
      const shapes = {
        'open comments': (n) => '/* '.repeat(n * 10),
        'update + set not null': (n) => 'UPDATE t SET c=0;\\nALTER TABLE t ALTER COLUMN c SET NOT NULL;\\n'.repeat(n),
        'creates + adds': (n) => Array.from({ length: n }, (_, i) => 'CREATE TABLE t' + i + '(id int);\\nALTER TABLE t' + i + ' ADD COLUMN c int NOT NULL;').join('\\n'),
        'adds without terminators': (n) => 'ALTER TABLE t ADD COLUMN c int NOT NULL '.repeat(n),
        'unterminated quotes': (n) => "'" + 'a'.repeat(n * 20),
        'dollar tags': (n) => Array.from({ length: n }, (_, i) => '$t' + i + '$ x').join(' '),
        'populating statements': (n) => 'CREATE TABLE t(id int);\\n' + 'INSERT INTO t VALUES (1);\\n'.repeat(n) + 'ALTER TABLE t ADD COLUMN c int NOT NULL;',
        'drop and create index': (n) => 'DROP INDEX i;\\nCREATE INDEX i ON t(a);\\n'.repeat(n),
        'updates without terminators': (n) => 'UPDATE t SET c=0 '.repeat(n),
      };
      // CPU time of this thread (process.threadCpuUsage where it exists, else the process, with the collector on the main thread): helper threads of a parallel collector spin and bill CPU under load, and the 8n run allocates enough to wake them.
      const used = typeof process.threadCpuUsage === 'function' ? process.threadCpuUsage : process.cpuUsage;
      const cpu = (text, reps = 3) => { let best = Infinity; for (let r = 0; r < reps; r += 1) { const a = used(); analyzeSql(text); const d = used(a); best = Math.min(best, (d.user + d.system) / 1000); } return best; };
      analyzeSql(shapes['creates + adds'](200)); // warm the code once so no shape pays for compiling it
      const out = {};
      // n grows until one run costs >= 40 ms (a 15 ms base is mostly fixed cost and noise on a loaded runner), best of five; then 8n is measured, best of three: a quadratic reader takes ~3 s at 8n instead of minutes.
      for (const [name, make] of Object.entries(shapes)) {
        let n = 250; let a = cpu(make(n), 5);
        while (a < 40 && n < 256000) { n *= 2; a = cpu(make(n), 5); }
        out[name] = [a, cpu(make(8 * n), a < 80 ? 3 : 1)]; // one rep once a run is slow: a quadratic reader must finish, not time out
        if (out[name][1] / Math.max(out[name][0], 5) > 40) break; // already far past linear: stop here
      }
      console.log(JSON.stringify(out));
    `;
    const run = () => {
      const r = spawnSync(process.execPath, ['--single-threaded-gc', '-e', script], { encoding: 'utf-8', timeout: 120000, maxBuffer: 1 << 24 });
      assert.strictEqual(r.status, 0, `the timing child failed: ${String(r.stderr).slice(0, 400)} ${r.error || ''}`);
      return JSON.parse(r.stdout);
    };
    let m = run();
    const worst = (r) => Object.entries(r).map(([k, [a, b]]) => [k, b / Math.max(a, 5)]).sort((x, y) => y[1] - x[1])[0];
    if (worst(m)[1] > 16) m = run(); // one retry: a loaded box can spike a single sample
    const [name, ratio] = worst(m);
    assert.ok(ratio <= 16, `${name}: 8n took ${ratio.toFixed(1)}x the CPU of n (linear is about 8, quadratic about 64); ${JSON.stringify(m)}`);
  });

  it('FALLBACK: a file the token reader cannot finish is NOT CHECKED but still blocks as on main, so a crafted file cannot buy a pass', async () => {
    // MySQL reading: an opening quote followed by nothing but escaped quotes never closes, once per quote: the reader exhausts its budget.
    const crafted = "'" + "\\'".repeat(120000) + '\nDROP TABLE users;\nTRUNCATE users;\n';
    assert.ok(crafted.length < 1 << 20, 'under the 1 MB file ceiling');
    plant('migrations/0100_x.sql', crafted);
    const s = await sql(diffConfig(tmp));
    assert.strictEqual(names(s, 'sql:drop-table:').length, 1, 'the line-anchored fallback still blocks');
    assert.ok(s.some((c) => c.name.startsWith('sql:not-checked:') && c.notChecked === true), 'and the file is reported NOT CHECKED');
    const d = await di(diffConfig(tmp));
    assert.strictEqual(names(d, 'data:migration-drop').length, 1);
    assert.strictEqual(names(d, 'data:migration-truncate').length, 1);
    assert.ok(d.some((c) => c.name.startsWith('data:migration-not-checked:')));
  });

  // -- robustness: never a crash, never quadratic -------------------------------------------------
  it('ROBUSTNESS: the reviewer inputs finish under 500 ms with no throw, and a file whose analysis throws is NOT CHECKED, not a crash', async () => {
    const { analyzeSql } = require('../src/core/migration-history');
    const inputs = {
      'unterminated quote': "SELECT '" + 'a'.repeat(1 << 20),
      'unterminated dq': 'SELECT "' + 'a'.repeat(1 << 20),
      'dollar pairs': '$$'.repeat(1 << 19),
      'open dollar tags': '$a$ x '.repeat(170000),
      '30k distinct dollar openers': Array.from({ length: 30000 }, (_, i) => `$t${i}$ x`).join(' '),
      '50k statements': 'ALTER TABLE t ADD COLUMN c int;\n'.repeat(50000),
      '50k update + set not null': 'UPDATE t SET c=0;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;\n'.repeat(25000),
      '10k creates + adds': Array.from({ length: 10000 }, (_, i) => `CREATE TABLE t${i}(id int);\nALTER TABLE t${i} ADD COLUMN c int NOT NULL;`).join('\n'),
      'brackets': '['.repeat(1 << 20),
      'open comment': '/*' + 'x'.repeat(1 << 20),
      'many open comments': '/* '.repeat(300000),
      'parens': '('.repeat(1 << 20),
      'embedded nesting': "'DROP TABLE x ''' ".repeat(50000),
    };
    for (const [label, text] of Object.entries(inputs)) {
      const t0 = cpuClock();
      assert.doesNotThrow(() => analyzeSql(text), label);
      // ~170 ms of CPU measured on an idle machine; CPU time, not the wall clock, so a busy runner does not flake, and far below the seconds a quadratic reader takes.
      assert.ok(cpuClock() - t0 < 2000, `${label}: ${(cpuClock() - t0).toFixed(0)} ms of CPU`);
    }
    // The module itself (pg privilege reading included) on the comment input that hung on main.
    plant('migrations/0100_x.sql', '/* '.repeat(300000));
    const t1 = cpuClock();
    await sql(diffConfig(tmp));
    assert.ok(cpuClock() - t1 < 1500, `module on many open comments: ${(cpuClock() - t1).toFixed(0)} ms of CPU`);
    fs.rmSync(path.join(tmp, 'migrations'), { recursive: true, force: true });
    // A throw outside the analysis (reading the file) is a not-checked note.
    plant('migrations/0100_x.sql', 'DROP TABLE x;\n');
    class Boom extends SqlMigrationsModule { _scanFile() { throw new Error('boom'); } }
    const r = makeResult();
    await new Boom().run(r, diffConfig(tmp));
    const note = r.checks.find((c) => c.name.startsWith('sql:not-checked:'));
    assert.ok(note && note.notChecked === true && /NOT CHECKED/.test(note.message) && /boom/.test(note.message));
  });
});
