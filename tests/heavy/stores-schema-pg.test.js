// =============================================================================
// STORES THAT STOPPED CREATING TABLES, ON A REAL POSTGRESQL (ADR-003 stage 3, batch 1)
// =============================================================================
// (a) on a database built ONLY by the migration runner, each converted store performs
//     its core write and read, and issues no DDL of its own
// (b) on an EMPTY database (no migrations, no ledger) every store reports
//     schema_not_checked ("schema at 0, needs 1") and creates nothing
// When no PostgreSQL 16+ is installed the suite says NOT CHECKED, never a pass;
// GATETEST_REQUIRE_PG=1 turns that into a failure.
// =============================================================================

'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startLocalPg } = require('../helpers/pg-local');
const { CONVERTED_STORES } = require('../helpers/ddl-extract');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const gate = require('../../website/app/lib/migrate/require-schema');
const { createSql, closePools } = require('../../website/app/lib/db-driver');

const LIB = path.join(__dirname, '..', '..', 'website', 'app', 'lib');
const lib = (name) => require(path.join(LIB, name));
const MIGRATIONS = path.join(__dirname, '..', '..', 'website', 'migrations', 'schema');
const ENV = { ...process.env, GATETEST_DB_DRIVER: 'pg' };
const DDL = /\b(?:CREATE|ALTER|DROP)\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)\b/i;

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# stores-schema-pg: ${skip}\n`);
const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

/** A tagged-template sql over database `db` that records every statement it is asked to run. */
function spied(db) {
  const real = createSql(pg.urlFor(db), {}, ENV);
  const texts = [];
  const sql = (strings, ...values) => { texts.push(strings.join('?')); return real(strings, ...values); };
  sql.query = (text, params) => { texts.push(text); return real.query(text, params); };
  sql.texts = texts;
  return sql;
}

/** Each converted store: a core write, then a read that must see it. */
const STORES = {
  'notify-store.js': async (sql) => {
    const s = lib('notify-store');
    await s.addSignup(sql, { email: 'Reader@Example.com', topic: 'pentest' });
    assert.deepEqual((await s.listSignups(sql, 'pentest')).map((r) => r.email), ['reader@example.com']);
    assert.deepEqual(await s.removeSignup(sql, { email: 'reader@example.com', topic: 'pentest' }), { ok: true, removed: true });
  },
  'maintenance-runs.js': async (sql) => {
    const s = lib('maintenance-runs');
    assert.equal(await s.claimRun(sql, 'job-a'), true);
    await s.finishRun(sql, 'job-a', { status: 'ok', detail: { n: 1 } });
    assert.equal(await s.claimRun(sql, 'job-a'), false, 'ok within the day is not due');
    const [row] = await sql`SELECT last_status FROM maintenance_runs WHERE job = 'job-a'`;
    assert.equal(row.last_status, 'ok');
  },
  'fixes-store.js': async (sql) => {
    const s = lib('fixes-store');
    await s.recordFix({ sql, repoName: 'o/r', prUrl: 'https://example.test/pull/1', errorsFixed: 2, modulesFired: ['lint'] });
    assert.equal((await s.listFixes({ sql })).fixes.length, 1);
    assert.equal((await s.getFixStats({ sql })).total_fixes, 1);
  },
  'fix-registry-store.js': async (sql) => {
    const s = lib('fix-registry-store');
    await s.recordFix(sql, { repoName: 'o/r', prUrl: 'https://example.test/pull/2', modulesFired: ['lint'] });
    assert.equal((await s.listPublicFixes(sql)).length, 1);
    assert.equal(Number(await s.countPublicFixes(sql)), 1);
    await s.optOutRepo(sql, 'o/r');
    assert.equal(Number(await s.countPublicFixes(sql)), 0, 'an opted-out repo leaves the public count');
  },
  'dissent-store.js': async (sql) => {
    const s = lib('dissent-store');
    await s.ensureDissentTable(sql);
    await s.recordDissent({ sql, repoUrl: 'https://github.com/o/r', module: 'lint', patternHash: 'p1', kind: s.DISSENT_KINDS.FALSE_POSITIVE, reviewer: 'alice' });
    assert.equal((await s.aggregateDissentByModulePattern({ sql }))[0].dissent_count, 1);
    assert.equal((await s.listDissentForRepo({ sql, repoUrl: 'https://github.com/o/r' })).length, 1);
  },
  'module-confidence.js': async (sql) => {
    const s = lib('module-confidence');
    await s.ensureModuleConfidenceTable(sql);
    await s.upsertModuleConfidence({ sql, module: 'lint', patternHash: 'p1', score: 0.42, dissentCount: 3 });
    const got = await s.getConfidenceScore({ sql, module: 'lint', patternHash: 'p1' });
    assert.equal(Number(got.score), 0.42);
  },
  'suppression-command.js': async (sql) => {
    const s = lib('suppression-command');
    assert.equal(await s.recordSuppression(sql, { repository: 'o/r', rule: 'security:x', actor: 'a', prNumber: 3 }), true);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM rule_suppressions`)[0].n, 1);
  },
  'fix-recipe-store.js': async (sql) => {
    const s = lib('fix-recipe-store');
    const args = { sql, module: 'lint', issue: 'unused variable x', filePath: 'a.js' };
    await s.recordRecipe({ ...args, beforeContent: 'var x = 1;\n', afterContent: '\n', confidenceDelta: 0.4 });
    assert.ok(await s.lookupRecipe(args), 'the recorded recipe is found');
    assert.equal(Number((await s.getRecipeStats(sql)).total_recipes), 1);
  },
};

suite('converted stores on a real PostgreSQL', () => {
  after(async () => { gate.useAdapterForTests(null); await closePools(); pg.stop(); });

  it('the test covers exactly the converted stores', () => {
    const names = Object.keys(CONVERTED_STORES).map((f) => path.basename(f)).sort();
    assert.deepEqual(Object.keys(STORES).sort(), names);
  });

  it('(a) on a database built only by the runner, every store writes and reads with no DDL of its own', async () => {
    assert.equal((await pg.runScript('CREATE DATABASE stores_ok;')).code, 0);
    const adapter = fromUrl(pg.urlFor('stores_ok'), ENV);
    assert.equal((await runMigrations(adapter, MIGRATIONS)).status, 'applied');
    gate.useAdapterForTests(adapter);
    for (const [file, run] of Object.entries(STORES)) {
      const sql = spied('stores_ok');
      await run(sql);
      assert.ok(sql.texts.length > 0, `${file} ran statements`);
      assert.deepEqual(sql.texts.filter((t) => DDL.test(t)), [], `${file} issued DDL`);
    }
  });

  it('(b) on an empty database with no migrations every store is not checked and creates nothing', async () => {
    assert.equal((await pg.runScript('CREATE DATABASE stores_empty;')).code, 0);
    gate.useAdapterForTests(fromUrl(pg.urlFor('stores_empty'), ENV));
    for (const [file, run] of Object.entries(STORES)) {
      const sql = spied('stores_empty');
      await assert.rejects(() => run(sql), (e) => e.code === 'schema_not_checked' && /schema at 0, needs 1/.test(e.message), `${file} must be not checked`);
      assert.deepEqual(sql.texts, [], `${file} sent no statement to a database it could not vouch for`);
    }
    const tables = await createSql(pg.urlFor('stores_empty'), {}, ENV).query("SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'", []);
    assert.deepEqual(tables, [], 'nothing was created');
  });
});
