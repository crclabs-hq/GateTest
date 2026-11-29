'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const {
  SQL_MIGRATION_RULES,
  splitSqlStatements,
  scanSqlSource,
  scanSqlDirectory,
} = require('../src/core/sql-migration-prover');

describe('SQL migration prover — rule catalog', () => {
  it('exports all 5 deterministic rules with CWE and four-state verdicts', () => {
    assert.ok(Object.isFrozen(SQL_MIGRATION_RULES));
    assert.deepEqual(
      SQL_MIGRATION_RULES.map((r) => [r.id, r.cwe, r.verdict]),
      [
        ['sql-rls-disabled', 'CWE-284', 'BLOCKED'],
        ['sql-rls-permissive-policy', 'CWE-284', 'BLOCKED'],
        ['sql-security-definer-no-search-path', 'CWE-269', 'BLOCKED'],
        ['sql-public-or-anon-grant-all', 'CWE-732', 'BLOCKED'],
        ['sql-lock-unsafe-index', 'CWE-400', 'ADVISORY'],
      ],
    );
  });
});

describe('splitSqlStatements — linear-time lexical splitter', () => {
  it('ignores semicolons inside comments, strings, quoted identifiers, and dollar-quoted bodies', () => {
    const sql = [
      '-- leading comment; with semicolon;',
      '/* block comment; /* nested; comment */ still comment; */',
      "INSERT INTO notes (\"col;name\") VALUES ('hello; ''world;'''), (E'escaped\\';semi;');",
      'CREATE FUNCTION public.demo() RETURNS int LANGUAGE plpgsql AS $body$',
      'BEGIN',
      '  PERFORM 1; -- inner semicolon',
      '  RETURN 42;',
      'END;',
      '$body$;',
      'SELECT $$a;b;c$$;',
    ].join('\n');

    const stmts = splitSqlStatements(sql);
    assert.equal(stmts.length, 3);
    assert.equal(stmts[0].startLine, 3);
    assert.equal(stmts[0].endLine, 3);
    assert.equal(stmts[1].startLine, 4);
    assert.equal(stmts[1].endLine, 9);
    assert.equal(stmts[2].startLine, 10);
    assert.equal(stmts[2].endLine, 10);
  });

  it('ignores rule-like keywords inside comments, strings, and dollar-quoted bodies', () => {
    const sql = [
      '-- ALTER TABLE users DISABLE ROW LEVEL SECURITY;',
      '/* GRANT ALL ON TABLE users TO PUBLIC; CREATE POLICY p ON users FOR ALL USING (true); */',
      "INSERT INTO audit_log (msg) VALUES ('ALTER TABLE users DISABLE ROW LEVEL SECURITY;');",
      'CREATE FUNCTION public.safe_note() RETURNS text LANGUAGE sql AS $$',
      '  SELECT \'SECURITY DEFINER; GRANT ALL ON TABLE users TO anon;\';',
      '$$;',
    ].join('\n');

    const res = scanSqlSource(sql, 'safe-comments.sql');
    assert.equal(res.verdict, 'PASSED');
    assert.equal(res.findings.length, 0);
  });
});

describe('Rule 1: sql-rls-disabled (CWE-284, BLOCKED)', () => {
  it('positive control: flags ALTER TABLE ... DISABLE ROW LEVEL SECURITY', () => {
    const sql = [
      'ALTER TABLE public.profiles DISABLE ROW LEVEL SECURITY;',
      'ALTER TABLE IF EXISTS ONLY "public"."orders" ADD COLUMN note text, DISABLE ROW LEVEL SECURITY;',
    ].join('\n');
    const res = scanSqlSource(sql, '001_rls_off.sql');
    assert.equal(res.verdict, 'BLOCKED');
    assert.equal(res.findings.length, 2);
    assert.equal(res.findings[0].ruleId, 'sql-rls-disabled');
    assert.equal(res.findings[0].cwe, 'CWE-284');
    assert.equal(res.findings[0].line, 1);
    assert.equal(res.findings[1].line, 2);
  });

  it('negative control: stays quiet on ENABLE and FORCE ROW LEVEL SECURITY', () => {
    const sql = [
      'ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;',
      'ALTER TABLE public.profiles FORCE ROW LEVEL SECURITY;',
    ].join('\n');
    const res = scanSqlSource(sql, '001_rls_on.sql');
    assert.equal(res.verdict, 'PASSED');
    assert.deepEqual(res.findings, []);
  });
});

describe('Rule 2: sql-rls-permissive-policy (CWE-284, BLOCKED)', () => {
  it('positive control: flags FOR ALL, omitted FOR, INSERT, UPDATE, DELETE with USING/WITH CHECK (true)', () => {
    const sql = [
      'CREATE POLICY open_all ON public.profiles FOR ALL USING (true);',
      'CREATE POLICY implicit_all ON public.profiles USING (true);',
      'CREATE POLICY open_insert ON public.posts FOR INSERT WITH CHECK (true);',
      'CREATE POLICY open_update ON public.posts FOR UPDATE USING (true) WITH CHECK (true);',
      'CREATE POLICY open_delete ON public.posts FOR DELETE USING (auth.uid() = user_id OR true);',
    ].join('\n');
    const res = scanSqlSource(sql, '002_bad_policies.sql');
    assert.equal(res.verdict, 'BLOCKED');
    assert.equal(res.findings.length, 5);
    assert.deepEqual(res.findings.map((f) => f.line), [1, 2, 3, 4, 5]);
    assert.ok(res.findings.every((f) => f.ruleId === 'sql-rls-permissive-policy' && f.cwe === 'CWE-284'));
  });

  it('negative control: stays quiet on owner-scoped policies, read-only FOR SELECT, and RESTRICTIVE policies', () => {
    const sql = [
      'CREATE POLICY user_own ON profiles FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);',
      'CREATE POLICY public_catalog_read ON public_catalog FOR SELECT USING (true);',
      'CREATE POLICY guard_restrictive ON profiles AS RESTRICTIVE FOR ALL USING (true);',
      'CREATE POLICY conjunctive_guard ON profiles FOR UPDATE USING (true AND auth.uid() = user_id);',
    ].join('\n');
    const res = scanSqlSource(sql, '002_good_policies.sql');
    assert.equal(res.verdict, 'PASSED');
    assert.deepEqual(res.findings, []);
  });
});

describe('Rule 3: sql-security-definer-no-search-path (CWE-269, BLOCKED)', () => {
  it('positive control: flags SECURITY DEFINER function missing SET search_path (before or after $$ body)', () => {
    const sql = [
      'CREATE OR REPLACE FUNCTION public.promote_user(uid uuid)',
      'RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$',
      'BEGIN',
      '  UPDATE users SET role = \'admin\' WHERE id = uid;',
      'END;',
      '$$;',
      '',
      'CREATE FUNCTION public.cleanup_old() RETURNS void AS $fn$',
      'BEGIN DELETE FROM sessions; END;',
      '$fn$ LANGUAGE plpgsql SECURITY DEFINER;',
    ].join('\n');
    const res = scanSqlSource(sql, '003_definer_bad.sql');
    assert.equal(res.verdict, 'BLOCKED');
    assert.equal(res.findings.length, 2);
    assert.equal(res.findings[0].ruleId, 'sql-security-definer-no-search-path');
    assert.equal(res.findings[0].cwe, 'CWE-269');
    assert.equal(res.findings[0].line, 1);
    assert.equal(res.findings[1].line, 8);
  });

  it('negative control: stays quiet with explicit SET search_path or SECURITY INVOKER', () => {
    const sql = [
      'CREATE FUNCTION public.handle_user() RETURNS trigger',
      'LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$',
      'BEGIN',
      '  RETURN NEW;',
      'END;',
      '$$;',
      'CREATE OR REPLACE FUNCTION public.audit_op() RETURNS void AS $$',
      'BEGIN PERFORM 1; END;',
      '$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path TO \'\';',
      'CREATE FUNCTION public.normal_fn() RETURNS int LANGUAGE sql SECURITY INVOKER AS $$ SELECT 1; $$;',
    ].join('\n');
    const res = scanSqlSource(sql, '003_definer_good.sql');
    assert.equal(res.verdict, 'PASSED');
    assert.deepEqual(res.findings, []);
  });
});

describe('Rule 4: sql-public-or-anon-grant-all (CWE-732, BLOCKED)', () => {
  it('positive control: flags GRANT ALL [PRIVILEGES] to PUBLIC or anon', () => {
    const sql = [
      'GRANT ALL ON TABLE public.orders TO anon;',
      'GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA public TO PUBLIC;',
      'GRANT ALL ON SCHEMA public TO authenticated, "anon";',
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon;',
    ].join('\n');
    const res = scanSqlSource(sql, '004_grant_bad.sql');
    assert.equal(res.verdict, 'BLOCKED');
    assert.equal(res.findings.length, 4);
    assert.deepEqual(res.findings.map((f) => f.line), [1, 2, 3, 4]);
    assert.ok(res.findings.every((f) => f.ruleId === 'sql-public-or-anon-grant-all' && f.cwe === 'CWE-732'));
  });

  it('negative control: stays quiet on least-privilege SELECT to anon or GRANT ALL to app_owner', () => {
    const sql = [
      'GRANT SELECT ON public_catalog TO anon;',
      'GRANT ALL ON TABLE orders TO app_owner;',
      'GRANT ALL PRIVILEGES ON TABLE orders TO anon_admin;',
      'REVOKE ALL ON TABLE orders FROM PUBLIC;',
    ].join('\n');
    const res = scanSqlSource(sql, '004_grant_good.sql');
    assert.equal(res.verdict, 'PASSED');
    assert.deepEqual(res.findings, []);
  });
});

describe('Rule 5: sql-lock-unsafe-index (ADVISORY)', () => {
  it('positive control: flags CREATE [UNIQUE] INDEX without CONCURRENTLY on existing tables', () => {
    const sql = [
      'CREATE INDEX idx_orders_user ON public.orders (user_id);',
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email ON users (email);',
    ].join('\n');
    const res = scanSqlSource(sql, '005_index_lock.sql');
    assert.equal(res.verdict, 'ADVISORY');
    assert.equal(res.summary.blocked, 0);
    assert.equal(res.summary.advisory, 2);
    assert.deepEqual(res.findings.map((f) => [f.ruleId, f.verdict, f.line]), [
      ['sql-lock-unsafe-index', 'ADVISORY', 1],
      ['sql-lock-unsafe-index', 'ADVISORY', 2],
    ]);
  });

  it('negative control: stays quiet for CONCURRENTLY and indexes on tables created in the same migration', () => {
    const sql = [
      'CREATE INDEX CONCURRENTLY idx_orders_user ON orders (user_id);',
      'CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_users_email ON public.users (email);',
      'CREATE TABLE public.invoices (id bigint PRIMARY KEY, tenant_id uuid NOT NULL);',
      'CREATE INDEX idx_invoices_tenant ON invoices (tenant_id);',
    ].join('\n');
    const res = scanSqlSource(sql, '005_index_safe.sql');
    assert.equal(res.verdict, 'PASSED');
    assert.deepEqual(res.findings, []);
  });
});

describe('scanSqlDirectory — containment, WALK_EXCLUDES, O_NOFOLLOW, four-state honesty', () => {
  it('reports NOT CHECKED when directory has no .sql files or does not exist', (t) => {
    const dir = makeTempDir('gt-sql-empty-');
    t.after(() => removeTempDir(dir));
    fs.writeFileSync(path.join(dir, 'README.md'), '# no sql here\n', 'utf8');

    const emptyRes = scanSqlDirectory(dir);
    assert.equal(emptyRes.verdict, 'NOT CHECKED');
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.summary.filesScanned, 0);

    const missingRes = scanSqlDirectory(path.join(dir, 'does-not-exist'));
    assert.equal(missingRes.verdict, 'NOT CHECKED');
    assert.equal(missingRes.ok, false);
  });

  it('skips WALK_EXCLUDES directories and rejects symlink escapes via O_NOFOLLOW', (t) => {
    const root = makeTempDir('gt-sql-root-');
    const outside = makeTempDir('gt-sql-outside-');
    t.after(() => {
      removeTempDir(root);
      removeTempDir(outside);
    });

    const migDir = path.join(root, 'migrations');
    const excludedDir = path.join(root, 'node_modules', 'pkg');
    fs.mkdirSync(migDir, { recursive: true });
    fs.mkdirSync(excludedDir, { recursive: true });

    const outsideSecretSql = path.join(outside, 'escape.sql');
    fs.writeFileSync(outsideSecretSql, 'ALTER TABLE secrets DISABLE ROW LEVEL SECURITY;\n', 'utf8');
    fs.writeFileSync(path.join(excludedDir, 'ignored.sql'), 'ALTER TABLE ignored DISABLE ROW LEVEL SECURITY;\n', 'utf8');
    fs.writeFileSync(path.join(migDir, '001_clean.sql'), 'ALTER TABLE public.items ENABLE ROW LEVEL SECURITY;\n', 'utf8');

    fs.symlinkSync(outsideSecretSql, path.join(migDir, '999_escape.sql'));
    fs.symlinkSync(outside, path.join(migDir, 'linked_dir'));

    const res = scanSqlDirectory(root);
    assert.equal(res.verdict, 'PASSED');
    assert.deepEqual(res.scannedFiles, ['migrations/001_clean.sql']);
    assert.equal(res.findings.length, 0);
    assert.ok(res.notChecked.some((n) => n.file === 'migrations/999_escape.sql' && /O_NOFOLLOW|symlink/i.test(n.reason)));
    assert.ok(res.notChecked.some((n) => n.file === 'migrations/linked_dir' && /O_NOFOLLOW|symlink/i.test(n.reason)));
  });

  it('scans a 1 MB SQL migration file in strictly linear time (< 500 ms)', (t) => {
    const dir = makeTempDir('gt-sql-stress-');
    t.after(() => removeTempDir(dir));

    const chunk = 'SELECT id, tenant_id FROM public.events WHERE status = \'active\'; -- keep linear\n';
    const repeats = Math.ceil((1024 * 1024) / chunk.length);
    const bigSql = `${chunk.repeat(repeats)}ALTER TABLE public.orders DISABLE ROW LEVEL SECURITY;\n`;
    assert.ok(Buffer.byteLength(bigSql, 'utf8') >= 1024 * 1024);

    const filePath = path.join(dir, 'stress.sql');
    fs.writeFileSync(filePath, bigSql, 'utf8');

    const t0 = performance.now();
    const res = scanSqlDirectory(dir);
    const elapsedMs = performance.now() - t0;

    assert.equal(res.verdict, 'BLOCKED');
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].ruleId, 'sql-rls-disabled');
    assert.ok(elapsedMs < 500, `1 MB SQL scan took ${elapsedMs.toFixed(1)} ms (budget < 500 ms)`);
  });
});
