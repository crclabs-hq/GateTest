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
    assert.deepStrictEqual(names(await sql(diffConfig(tmp)), 'sql:drop-table'), []);
    assert.deepStrictEqual(names(await di(diffConfig(tmp)), 'data:migration-drop'), []);
    plant('db/clickhouse/migrations/05_drop.sql', 'DROP TABLE umami.website_event_stats_hourly;\n');
    assert.strictEqual(names(await sql(diffConfig(tmp)), 'sql:drop-table:').length, 1);
    assert.strictEqual(names(await di(diffConfig(tmp)), 'data:migration-drop').length, 1);
  });

  // -- item 2: the view exemption compares qualified names, from code tokens, after the drop ----
  it('FIRE: the view exemption needs the same qualified name, real code, and a CREATE after the DROP', async () => {
    const cases = [
      'DROP TABLE v;\nCREATE VIEW w AS SELECT 1;', // another name
      'DROP TABLE a.v;\nCREATE VIEW b.v AS SELECT 1;', // another schema
      'DROP TABLE v;\nCREATE VIEW public.v AS SELECT 1;', // unqualified vs qualified: no default-schema folding
      'DROP TABLE v;\n-- CREATE VIEW v AS SELECT 1;', // a comment
      "DROP TABLE v;\nINSERT INTO t VALUES ('CREATE VIEW v AS SELECT 1');", // a string literal
      'CREATE VIEW v AS SELECT 1;\nDROP TABLE v;', // created BEFORE the drop
    ];
    for (const text of cases) {
      const r = await fires(text, 'sql:drop-table:', 'data:migration-drop');
      assert.deepStrictEqual(r, { s: 1, d: 1 }, text);
    }
    const quiet = await fires('DROP TABLE "public"."v";\nCREATE OR REPLACE VIEW public.v AS SELECT 1;', 'sql:drop-table:', 'data:migration-drop');
    assert.deepStrictEqual(quiet, { s: 0, d: 0 });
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
  it('FIRE / QUIET twins: an UPDATE, CREATE VIEW, CREATE TABLE or CREATE INDEX inside a DO block, routine body, conditional or EXECUTE string earns nothing', async () => {
    const nested = [
      ['DO $$ BEGIN IF false THEN UPDATE t SET c = 0; END IF; END $$;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;', 'sql:set-notnull:'],
      ['DO $$ BEGIN UPDATE t SET c = 0; END $$;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;', 'sql:set-notnull:'],
      ['CREATE FUNCTION f() RETURNS void AS $$ UPDATE t SET c = 0; $$ LANGUAGE sql;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;', 'sql:set-notnull:'],
      ["EXECUTE 'UPDATE t SET c = 0';\nALTER TABLE t ALTER COLUMN c SET NOT NULL;", 'sql:set-notnull:'],
      ['CREATE PROCEDURE p() BEGIN UPDATE t SET c = 0; END;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;', 'sql:set-notnull:'],
      ['DROP TABLE v;\nDO $$ BEGIN IF false THEN CREATE VIEW v AS SELECT 1; END IF; END $$;', 'sql:drop-table:'],
      ['DROP TABLE v;\nCREATE VIEW IF NOT EXISTS v AS SELECT 1;', 'sql:drop-table:'],
      ['DO $$ BEGIN CREATE TABLE t (id int); END $$;\nALTER TABLE t ADD COLUMN c int NOT NULL;', 'sql:add-notnull-no-default:'],
      ['DROP INDEX i ON t;\nDO $$ BEGIN CREATE INDEX i ON t(a); END $$;', 'sql:drop-index-not-concurrent:'],
    ];
    for (const [text, prefix] of nested) assert.deepStrictEqual(await fires(text, prefix, null), { s: 1, d: 0 }, text);
    const topLevel = [
      ['UPDATE t SET c = 0;\nALTER TABLE t ALTER COLUMN c SET NOT NULL;', 'sql:set-notnull:'],
      ['DROP TABLE v;\nCREATE VIEW v AS SELECT 1;', 'sql:drop-table:'],
      ['CREATE TABLE t (id int);\nALTER TABLE t ADD COLUMN c int NOT NULL;', 'sql:add-notnull-no-default:'],
    ];
    for (const [text, prefix] of topLevel) assert.deepStrictEqual(await fires(text, prefix, null), { s: 0, d: 0 }, text);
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
      const t0 = Date.now();
      assert.doesNotThrow(() => analyzeSql(text), label);
      assert.ok(Date.now() - t0 < 500, `${label}: ${Date.now() - t0} ms`);
    }
    // The module itself (pg privilege reading included) on the comment input that hung on main.
    plant('migrations/0100_x.sql', '/* '.repeat(300000));
    const t1 = Date.now();
    await sql(diffConfig(tmp));
    assert.ok(Date.now() - t1 < 1500, `module on many open comments: ${Date.now() - t1} ms`);
    fs.rmSync(path.join(tmp, 'migrations'), { recursive: true, force: true });
    // A throw inside one file's analysis is a not-checked note.
    plant('migrations/0100_x.sql', 'DROP TABLE x;\n');
    class Boom extends SqlMigrationsModule { _scanFile() { throw new Error('boom'); } }
    const r = makeResult();
    await new Boom().run(r, diffConfig(tmp));
    const note = r.checks.find((c) => c.name.startsWith('sql:not-checked:'));
    assert.ok(note && note.notChecked === true && /NOT CHECKED/.test(note.message) && /boom/.test(note.message));
  });
});

// -- item 6: the CLI path. A migration git can tell is new is not hidden by the whole-repo advisory ----
describe('whole-repo and --diff runs inside a git work tree (throwaway repositories)', () => {
  let tmp;
  const git = (...args) => execFileSync('git', args, { cwd: tmp, stdio: 'pipe' }).toString();
  const write = (rel, text) => {
    const abs = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  };
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sqlgit-'));
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 't@example.invalid');
    git('config', 'user.name', 't');
    git('config', 'commit.gpgsign', 'false');
    write('package.json', '{"name":"t","version":"1.0.0"}\n');
    write('migrations/001_old.sql', 'ALTER TABLE a DROP COLUMN b;\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
  });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  const scan = (flag) => {
    const args = [path.join(REPO, 'bin', 'gatetest.js'), '--module', 'sqlMigrations', ...(flag ? [flag] : []), '--json'];
    const r = spawnSync(process.execPath, args, { cwd: tmp, encoding: 'utf-8', env: { ...process.env, GATETEST_NO_TELEMETRY: '1' }, timeout: 120000 });
    const report = JSON.parse(r.stdout);
    return {
      blocking: [...new Set(report.issues.filter((i) => i.blocking).map((i) => i.file))],
      note: report.issues.find((i) => i.ruleId === 'sql:historical-destructive'),
    };
  };

  it('whole repo, everything committed on main: the old migration is advisory (judged against git)', () => {
    const r = scan();
    assert.deepStrictEqual(r.blocking, []);
    assert.match(r.note.message, /Judged against git: .*committed on main/);
  });

  it('whole repo, a new migration added on a branch: it blocks; the migration committed on main stays advisory', () => {
    git('checkout', '-q', '-b', 'feature');
    write('migrations/002_new.sql', 'DROP TABLE x;\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'add 002');
    const r = scan();
    assert.deepStrictEqual(r.blocking, ['migrations/002_new.sql']);
    assert.match(r.note.message, /^1 historical migration/);
    assert.deepStrictEqual(r.note.files.map((f) => f.path), ['migrations/001_old.sql']);
  });

  it('whole repo, a new UNTRACKED migration blocks and the committed one stays advisory', () => {
    write('migrations/002_new.sql', 'DROP TABLE x;\n');
    const r = scan();
    assert.deepStrictEqual(r.blocking, ['migrations/002_new.sql']);
    assert.ok(r.note);
  });

  it('whole repo, a migration with uncommitted edits blocks', () => {
    write('migrations/001_old.sql', 'ALTER TABLE a DROP COLUMN b;\nALTER TABLE a DROP COLUMN c;\n');
    const r = scan();
    assert.deepStrictEqual(r.blocking, ['migrations/001_old.sql']);
  });

  it('--diff with an UNTRACKED new migration blocks (git diff alone does not list untracked files)', () => {
    write('migrations/002_new.sql', 'DROP TABLE x;\n');
    const r = scan('--diff');
    assert.deepStrictEqual(r.blocking, ['migrations/002_new.sql']);
    assert.strictEqual(r.note, undefined, 'the old migration is outside the diff: not read, not reported');
  });

  it('--diff counts untracked files as changed but never ignored ones (.gitignore stays honoured for every module)', () => {
    const { GateTestRunner } = require('../src/core/runner');
    const { GateTestConfig } = require('../src/core/config');
    write('.gitignore', 'ignored.sql\nbuild/\n');
    git('add', '.gitignore');
    git('commit', '-q', '-m', 'ignore');
    write('migrations/002_new.sql', 'DROP TABLE x;\n');
    write('ignored.sql', 'DROP TABLE y;\n');
    write('build/out.js', 'x\n');
    const changed = new GateTestRunner(new GateTestConfig(tmp))._getChangedFiles().sort();
    assert.deepStrictEqual(changed, ['migrations/002_new.sql']);
  });

  it('--diff with nothing changed is an empty diff, not a whole-repo scan: no blockers and no note', () => {
    const r = scan('--diff');
    assert.deepStrictEqual(r.blocking, []);
    assert.strictEqual(r.note, undefined);
  });

  // Applied must be PROVEN: by a resolved default-branch base, or by HEAD being the default branch.
  const runSql = async (root, cfg = {}) => { const r = makeResult(); await new SqlMigrationsModule().run(r, { projectRoot: root, ...cfg }); return r.checks; };
  const blockers = (checks) => [...new Set(checks.filter((c) => !c.passed && c.severity === 'error').map((c) => c.file))];

  it('whole repo: every file of a default-branch history is advisory and the note lists ALL of them', async () => {
    for (let n = 0; n < 7; n += 1) write(`migrations/00${n + 2}_drop_${n}.sql`, `DROP TABLE "Legacy${n}";\n`);
    git('add', '-A');
    git('commit', '-q', '-m', 'more history');
    const checks = await runSql(tmp);
    assert.deepStrictEqual(blockers(checks), []);
    const note = checks.find((c) => c.name === 'sql:historical-destructive');
    assert.match(note.message, /^8 historical migration\(s\)/);
    assert.strictEqual(note.files.length, 8);
    assert.ok(note.files.every((f) => typeof f.path === 'string' && Object.keys(f.rules).length > 0));
  });

  it('UNPROVEN: no base, HEAD not the default branch (an unrelated feature branch): everything blocks, one note says how to fix it', async () => {
    git('checkout', '-q', '--orphan', 'feature-x'); // unrelated history
    git('commit', '-q', '-m', 'root');
    git('branch', '-q', '-D', 'main');
    write('migrations/002_new.sql', 'DROP TABLE x;\n');
    const checks = await runSql(tmp);
    assert.deepStrictEqual(blockers(checks).sort(), ['migrations/001_old.sql', 'migrations/002_new.sql']);
    const note = checks.find((c) => c.name === 'sql:historical-destructive-unproven');
    assert.match(note.message, /no default-branch base could be resolved and HEAD is not provably the default branch/);
    assert.match(note.message, /git fetch origin|fetch-depth 0|--since|--pr|--diff/);
  });

  it('PROVEN by name: develop-default with no remote and no base is judged by the shared default-branch list, so committed history is advisory', async () => {
    git('checkout', '-q', '--orphan', 'develop');
    git('commit', '-q', '-m', 'root');
    git('branch', '-q', '-D', 'main');
    write('migrations/002_new.sql', 'DROP TABLE x;\n');
    const checks = await runSql(tmp);
    assert.deepStrictEqual(blockers(checks), ['migrations/002_new.sql'], 'untracked blocks, committed history is advisory');
    assert.match(checks.find((c) => c.name === 'sql:historical-destructive').message, /HEAD is the default branch "develop"/);
  });

  it('UNPROVEN: a detached HEAD with no base blocks everything', async () => {
    git('checkout', '-q', '--orphan', 'tmp-root');
    git('commit', '-q', '-m', 'root');
    git('branch', '-q', '-D', 'main');
    git('checkout', '-q', '--detach');
    const checks = await runSql(tmp);
    assert.deepStrictEqual(blockers(checks), ['migrations/001_old.sql']);
    assert.ok(checks.some((c) => c.name === 'sql:historical-destructive-unproven'));
  });

  describe('shallow clones (the customer CI default)', () => {
    let clones;
    const clone = (branch) => {
      const dest = path.join(clones, `clone-${branch}`);
      execFileSync('git', ['clone', '-q', '--depth', '1', '--branch', branch, `file://${tmp}`, dest], { stdio: 'pipe' });
      return dest;
    };
    beforeEach(() => {
      clones = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sqlclone-'));
      git('checkout', '-q', '-b', 'feature');
      write('migrations/002_new.sql', 'DROP TABLE x;\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'add 002 on the PR branch');
    });
    afterEach(() => { fs.rmSync(clones, { recursive: true, force: true }); });

    it('depth-1 clone of the PR branch: the base is not there, nothing is proven applied, so BOTH migrations block (as on main)', async () => {
      const checks = await runSql(clone('feature'));
      assert.deepStrictEqual(blockers(checks).sort(), ['migrations/001_old.sql', 'migrations/002_new.sql']);
      assert.ok(checks.some((c) => c.name === 'sql:historical-destructive-unproven'));
    });

    it('depth-1 clone of the default branch: origin/main is the base, HEAD sits on it, committed history is advisory', async () => {
      const checks = await runSql(clone('main'));
      assert.deepStrictEqual(blockers(checks), []);
      assert.match(checks.find((c) => c.name === 'sql:historical-destructive').message, /committed on origin\/main/);
    });
  });

  it('--diff pins untracked-only: a clean committed diff with one untracked file narrows to that file, exactly as a one-line edit narrows to the edited file', () => {
    const { GateTestRunner } = require('../src/core/runner');
    const { GateTestConfig } = require('../src/core/config');
    write('migrations/002_new.sql', 'DROP TABLE x;\n');
    assert.deepStrictEqual(new GateTestRunner(new GateTestConfig(tmp))._getChangedFiles(), ['migrations/002_new.sql']);
    fs.rmSync(path.join(tmp, 'migrations/002_new.sql'));
    write('migrations/001_old.sql', 'ALTER TABLE a DROP COLUMN b;\n-- edit\n');
    assert.deepStrictEqual(new GateTestRunner(new GateTestConfig(tmp))._getChangedFiles(), ['migrations/001_old.sql']);
  });

  it('no git at all: applied cannot be proven, so findings block as on main and the note says why', async () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sqlnogit-'));
    try {
      fs.mkdirSync(path.join(plain, 'migrations'));
      fs.writeFileSync(path.join(plain, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
      fs.writeFileSync(path.join(plain, 'migrations', '001.sql'), 'DROP TABLE x;\n');
      const checks = await runSql(plain);
      assert.deepStrictEqual(blockers(checks), ['migrations/001.sql']);
      assert.match(checks.find((c) => c.name === 'sql:historical-destructive-unproven').message, /no git history available to tell new migrations from applied ones/);
    } finally { fs.rmSync(plain, { recursive: true, force: true }); }
  });
});
