'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { tokenizeSqlDdl, splitSqlStatements, parseSqlDdlAst } = require('../src/core/ast-sql-ddl');
const SqlMigrationsModule = require('../src/modules/sql-migrations');
const { diffConfig } = require('./helpers/migration-diff');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) {
      this.checks.push({ name, passed, ...details });
    },
  };
}

async function scanMigration(tmp, rel, content) {
  const full = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  const result = makeResult();
  await new SqlMigrationsModule().run(result, diffConfig(tmp));
  return result.checks;
}

describe('ast-sql-ddl — lexer and statement splitter', () => {
  it('POSITIVE/NEGATIVE: ignores semicolons inside single-quoted strings, comments, and $$ dollar-quoted bodies', () => {
    const sql = [
      "-- comment; with; semicolons; DROP TABLE fake;",
      "/* block; comment; CREATE INDEX idx_fake ON t(a); */",
      "CREATE FUNCTION fn() RETURNS void AS $$",
      "BEGIN",
      "  PERFORM 1; PERFORM 2;",
      "END;",
      "$$ LANGUAGE plpgsql;",
      "INSERT INTO notes VALUES ('a; b; DROP TABLE fake; ''quoted;''');",
      "DROP TABLE real_table;",
    ].join('\n');

    const tokens = tokenizeSqlDdl(sql);
    const stmts = splitSqlStatements(tokens);
    assert.strictEqual(stmts.length, 3, 'must produce exactly 3 top-level statements');

    const ast = parseSqlDdlAst(sql);
    const drops = ast.nodes.filter((n) => n.type === 'DropTable');
    assert.strictEqual(drops.length, 1);
    assert.strictEqual(drops[0].table, 'real_table');
    assert.strictEqual(drops[0].line, 9);
    assert.strictEqual(ast.nodes.filter((n) => n.type === 'CreateIndex').length, 0);
    assert.strictEqual(ast.nodes.filter((n) => n.type === 'Transaction').length, 0);
  });

  it('handles tagged $body$ ... $body$ dollar quotes without leaking inner BEGIN/COMMIT', () => {
    const sql = [
      'CREATE FUNCTION setup() RETURNS void AS $body$',
      'BEGIN',
      '  CREATE INDEX idx_inner ON t(a);',
      'END;',
      '$body$ LANGUAGE plpgsql;',
      'CREATE INDEX CONCURRENTLY idx_outer ON users (email);',
    ].join('\n');

    const ast = parseSqlDdlAst(sql);
    const indexes = ast.nodes.filter((n) => n.type === 'CreateIndex');
    assert.strictEqual(indexes.length, 1);
    assert.strictEqual(indexes[0].indexName, 'idx_outer');
    assert.strictEqual(indexes[0].concurrently, true);
    assert.strictEqual(indexes[0].inTransaction, false);
    assert.strictEqual(indexes[0].line, 6);
  });
});

describe('ast-sql-ddl — structured DDL & DML AST nodes (control pairs)', () => {
  it('DROP TABLE & DROP COLUMN: detects real statements with exact 1-based line numbers and ignores comments/strings', () => {
    const positive = [
      'CREATE TABLE keep (id int);',
      'ALTER TABLE users DROP COLUMN legacy_flag;',
      'DROP TABLE IF EXISTS old_audit CASCADE;',
    ].join('\n');
    const astPos = parseSqlDdlAst(positive);
    const dropCol = astPos.nodes.find((n) => n.type === 'DropColumn');
    assert.ok(dropCol);
    assert.strictEqual(dropCol.table, 'users');
    assert.strictEqual(dropCol.column, 'legacy_flag');
    assert.strictEqual(dropCol.line, 2);

    const dropTbl = astPos.nodes.find((n) => n.type === 'DropTable');
    assert.ok(dropTbl);
    assert.strictEqual(dropTbl.table, 'old_audit');
    assert.strictEqual(dropTbl.ifExists, true);
    assert.strictEqual(dropTbl.cascade, true);
    assert.strictEqual(dropTbl.line, 3);

    const negative = [
      '-- ALTER TABLE users DROP COLUMN legacy_flag;',
      "SELECT 'DROP TABLE old_audit;';",
      '/* DROP TABLE old_audit; */',
    ].join('\n');
    const astNeg = parseSqlDdlAst(negative);
    assert.strictEqual(astNeg.nodes.filter((n) => n.type === 'DropColumn' || n.type === 'DropTable').length, 0);
  });

  it('TRUNCATE: detects TRUNCATE TABLE and ignores TRUNCATE(x, 2) function calls and strings', () => {
    const astPos = parseSqlDdlAst('\nTRUNCATE TABLE public.sessions;');
    const trunc = astPos.nodes.find((n) => n.type === 'Truncate');
    assert.ok(trunc);
    assert.strictEqual(trunc.schema, 'public');
    assert.strictEqual(trunc.table, 'sessions');
    assert.strictEqual(trunc.line, 2);

    const astNeg = parseSqlDdlAst("SELECT truncate(price, 2) FROM items;\nSELECT 'TRUNCATE TABLE sessions;';");
    assert.strictEqual(astNeg.nodes.filter((n) => n.type === 'Truncate').length, 0);
  });

  it('ADD COLUMN NOT NULL: flags missing DEFAULT and clears explicit DEFAULT / serial / identity', () => {
    const sql = [
      'ALTER TABLE users ADD COLUMN email TEXT NOT NULL;',
      "ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'member';",
      'ALTER TABLE users ADD COLUMN seq BIGSERIAL NOT NULL;',
      'ALTER TABLE users ADD COLUMN gid INT GENERATED BY DEFAULT AS IDENTITY NOT NULL;',
    ].join('\n');
    const adds = parseSqlDdlAst(sql).nodes.filter((n) => n.type === 'AddColumn');
    assert.strictEqual(adds.length, 4);
    assert.strictEqual(adds[0].missingDefault, true);
    assert.strictEqual(adds[0].line, 1);
    assert.strictEqual(adds[1].missingDefault, false);
    assert.strictEqual(adds[1].hasDefault, true);
    assert.strictEqual(adds[2].missingDefault, false);
    assert.strictEqual(adds[2].hasImplicitDefault, true);
    assert.strictEqual(adds[3].missingDefault, false);
    assert.strictEqual(adds[3].hasImplicitDefault, true);
  });

  it('CREATE INDEX & Transaction wrappers: tracks CONCURRENTLY and BEGIN/COMMIT state accurately', () => {
    const sql = [
      'BEGIN;',
      'CREATE INDEX CONCURRENTLY idx_bad ON users (email);',
      'COMMIT;',
      'CREATE INDEX idx_blocking ON users (created_at);',
      'CREATE UNIQUE INDEX CONCURRENTLY idx_ok ON users (slug);',
    ].join('\n');
    const ast = parseSqlDdlAst(sql);
    const tx = ast.nodes.filter((n) => n.type === 'Transaction');
    assert.deepStrictEqual(tx.map((t) => [t.action, t.line]), [['begin', 1], ['commit', 3]]);

    const idx = ast.nodes.filter((n) => n.type === 'CreateIndex');
    assert.strictEqual(idx.length, 3);
    assert.strictEqual(idx[0].concurrently, true);
    assert.strictEqual(idx[0].inTransaction, true);
    assert.strictEqual(idx[0].transactionStartLine, 1);
    assert.strictEqual(idx[0].line, 2);

    assert.strictEqual(idx[1].concurrently, false);
    assert.strictEqual(idx[1].inTransaction, false);
    assert.strictEqual(idx[1].line, 4);

    assert.strictEqual(idx[2].unique, true);
    assert.strictEqual(idx[2].concurrently, true);
    assert.strictEqual(idx[2].inTransaction, false);
    assert.strictEqual(idx[2].line, 5);
  });

  it('DELETE FROM / UPDATE without WHERE: distinguishes bare DML from filtered DML and ignores string-literal WHERE', () => {
    const sql = [
      'DELETE FROM sessions;',
      'DELETE FROM sessions WHERE expired_at < NOW();',
      "UPDATE users SET note = 'WHERE id = 1';",
      'UPDATE users SET active = false WHERE id = 42;',
    ].join('\n');
    const ast = parseSqlDdlAst(sql);
    const deletes = ast.nodes.filter((n) => n.type === 'Delete');
    assert.strictEqual(deletes.length, 2);
    assert.strictEqual(deletes[0].hasWhere, false);
    assert.strictEqual(deletes[0].line, 1);
    assert.strictEqual(deletes[1].hasWhere, true);
    assert.strictEqual(deletes[1].line, 2);

    const updates = ast.nodes.filter((n) => n.type === 'Update');
    assert.strictEqual(updates.length, 2);
    assert.strictEqual(updates[0].hasWhere, false);
    assert.strictEqual(updates[0].line, 3);
    assert.strictEqual(updates[1].hasWhere, true);
    assert.strictEqual(updates[1].line, 4);
  });

  it('handles adversarial unterminated inputs in linear time without throwing', () => {
    const adversarial = [
      "SELECT '" + 'a'.repeat(200000),
      '/* ' + 'x'.repeat(200000),
      '$unclosed$ ' + 'y'.repeat(200000),
      '('.repeat(100000),
    ];
    for (const input of adversarial) {
      assert.doesNotThrow(() => parseSqlDdlAst(input));
    }
  });
});

describe('SqlMigrationsModule — AST-backed false-positive elimination (control pairs)', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ast-sql-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('NEGATIVE: ignores CREATE INDEX, RENAME, ALTER COLUMN TYPE, ADD CONSTRAINT, and BEGIN inside strings and dollar-quoted function bodies', async () => {
    const safeSql = [
      'CREATE FUNCTION helper() RETURNS void AS $$',
      'BEGIN',
      '  PERFORM 1;',
      'END;',
      '$$ LANGUAGE plpgsql;',
      "INSERT INTO docs (body) VALUES ('",
      'CREATE INDEX idx_fake ON users (email);',
      'ALTER TABLE users RENAME COLUMN a TO b;',
      'ALTER TABLE users ALTER COLUMN email TYPE TEXT;',
      'ALTER TABLE users ADD CONSTRAINT chk_fake CHECK (age > 0);',
      "');",
      'CREATE INDEX CONCURRENTLY idx_real ON users (email);',
    ].join('\n');
    const checks = await scanMigration(tmp, 'migrations/001_safe.sql', safeSql);
    const flagged = checks.filter((c) => !c.passed);
    assert.deepStrictEqual(flagged, [], `expected zero findings on strings/dollar bodies, got: ${JSON.stringify(flagged)}`);
  });

  it('POSITIVE: flags real multi-line ADD CONSTRAINT without NOT VALID, RENAME, ALTER TYPE, and non-concurrent CREATE INDEX', async () => {
    const riskySql = [
      'ALTER TABLE users',
      '  ADD CONSTRAINT chk_age',
      '  CHECK (age >= 0);',
      'ALTER TABLE users',
      '  RENAME COLUMN old_name TO new_name;',
      'ALTER TABLE users',
      '  ALTER COLUMN bio TYPE TEXT;',
      'CREATE INDEX',
      '  idx_users_bio ON users (bio);',
    ].join('\n');
    const checks = await scanMigration(tmp, 'migrations/002_risky.sql', riskySql);
    assert.ok(checks.some((c) => c.name.startsWith('sql:add-constraint-validates:')));
    assert.ok(checks.some((c) => c.name.startsWith('sql:rename:')));
    assert.ok(checks.some((c) => c.name.startsWith('sql:alter-type:')));
    assert.ok(checks.some((c) => c.name.startsWith('sql:index-not-concurrent:')));
  });

  it('NEGATIVE: accepts multi-line CREATE INDEX CONCURRENTLY and multi-line ADD CONSTRAINT ... NOT VALID', async () => {
    const safeSql = [
      'CREATE UNIQUE INDEX',
      '  CONCURRENTLY idx_users_email',
      '  ON users (email);',
      'ALTER TABLE users',
      '  ADD CONSTRAINT chk_age',
      '  CHECK (age >= 0)',
      '  NOT VALID;',
    ].join('\n');
    const checks = await scanMigration(tmp, 'migrations/003_multiline_safe.sql', safeSql);
    assert.strictEqual(checks.find((c) => c.name.startsWith('sql:index-not-concurrent:')), undefined);
    assert.strictEqual(checks.find((c) => c.name.startsWith('sql:add-constraint-validates:')), undefined);
  });
});
