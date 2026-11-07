// =============================================================================
// THE ROUTE LIMITERS ON A REAL POSTGRES (GT-D.1 follow-up, 2026-10-27)
// =============================================================================
// tests/limiter-db-backed.test.js proves dbLimiter() through a fake `sql`. The
// upsert's cast, the (bucket, expires_ms) key and the prune are only proven by
// a real server. This runs the limiters routes actually use against a throwaway
// PostgreSQL (tests/helpers/pg-local.js: untyped parameters like the Neon driver):
//   - two namespaces keep independent limits for the SAME client
//   - two limiter instances of ONE namespace (two processes) share one limit,
//     including under concurrent hits: exactly the limit is admitted
//   - the namespace is in the stored bucket, so rows of one never count for another
// Without PostgreSQL 16+ the file is SKIPPED with "not checked: <reason>" (and
// fails under GATETEST_REQUIRE_PG=1); it never passes silently.
// =============================================================================

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

const { startLocalPg } = require('../helpers/pg-local');
const path = require('node:path');
const { dbLimiter } = require('../../website/app/lib/db-rate-limit.js');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const gate = require('../../website/app/lib/migrate/require-schema');
const MIGRATIONS = path.join(__dirname, '..', '..', 'website', 'migrations', 'schema');

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# limiter-namespaces-real-postgres: ${skip}\n`);

const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

const req = (ip) => ({ headers: { get: (n) => (n.toLowerCase() === 'x-forwarded-for' ? ip : null) } });

suite('route limiters on a real PostgreSQL', () => {
  after(() => { gate.useAdapterForTests(null); pg.stop(); });
  before(async () => {
    // ADR-003: the counter runs no DDL. On an empty database a closed limiter denies (nothing is counted),
    // after the migration runner has built the schema it counts.
    gate.useAdapterForTests(fromUrl(pg.url));
    const warn = console.warn; console.warn = () => {};
    try {
      const early = dbLimiter({ namespace: 'pg-early', preset: { windowMs: 60_000, maxRequests: 5 }, failMode: 'closed', getSql: () => pg.sql });
      const denied = await early.guard(req('10.9.9.9'));
      assert.equal(denied.allowed, false);
      assert.equal(denied.status, 503, 'no schema: the limiter could not count');
    } finally { console.warn = warn; }
    assert.equal((await pg.sql`SELECT to_regclass('public.rate_limit_windows') IS NOT NULL AS present`)[0].present, false, 'the limiter created nothing');
    assert.equal((await runMigrations(fromUrl(pg.url), MIGRATIONS)).status, 'applied');
    gate.useAdapterForTests(fromUrl(pg.url));
  });
  const preset = { windowMs: 60_000, maxRequests: 5 };
  const make = (namespace, extra = {}) => dbLimiter({ namespace, preset, getSql: () => pg.sql, ...extra });

  it('two namespaces keep independent limits for the same client', async () => {
    const a = make('pg-route-a');
    const b = make('pg-route-b');
    for (let i = 0; i < 5; i += 1) assert.equal((await a.guard(req('10.0.0.1'))).allowed, true);
    assert.equal((await a.guard(req('10.0.0.1'))).allowed, false, 'route a is spent');
    for (let i = 0; i < 5; i += 1) assert.equal((await b.guard(req('10.0.0.1'))).allowed, true, 'route b has its own count');
    assert.equal((await b.guard(req('10.0.0.1'))).allowed, false);
  });

  it('two limiter instances of one namespace share one limit, concurrently: exactly the limit is admitted', async () => {
    const p1 = make('pg-shared');
    const p2 = make('pg-shared');
    const hits = [];
    for (let i = 0; i < 4; i += 1) hits.push(p1.guard(req('10.0.0.2')), p2.guard(req('10.0.0.2')));
    const results = await Promise.all(hits);
    assert.equal(results.filter((r) => r.allowed).length, 5, '8 concurrent hits across two instances (4 each) admit exactly 5');
  });

  it('CONTROL: with MORE hits per instance than the limit the merged count is only ever stricter, never looser', async () => {
    const p1 = make('pg-shared-over');
    const p2 = make('pg-shared-over');
    const hits = [];
    for (let i = 0; i < 6; i += 1) hits.push(p1.guard(req('10.0.0.4')), p2.guard(req('10.0.0.4')));
    const admitted = (await Promise.all(hits)).filter((r) => r.allowed).length;
    assert.ok(admitted >= 1 && admitted <= 5, `admitted ${admitted}: never above the limit`);
  });

  it('the stored bucket carries the namespace, one row family per route', async () => {
    const rows = await pg.sql`SELECT bucket, hits FROM rate_limit_windows WHERE bucket LIKE ${'pg-%'} ORDER BY bucket`;
    const buckets = rows.map((r) => r.bucket);
    assert.ok(buckets.some((b) => b.startsWith('pg-route-a:')));
    assert.ok(buckets.some((b) => b.startsWith('pg-route-b:')));
    assert.ok(buckets.some((b) => b.startsWith('pg-shared:')));
    const shared = rows.find((r) => r.bucket.startsWith('pg-shared:'));
    assert.equal(Number(shared.hits), 8, 'every concurrent hit was counted, none lost');
  });

  it('a closed limiter over the live database behaves like an open one (it only changes the failure path)', async () => {
    const closed = make('pg-closed', { failMode: 'closed' });
    for (let i = 0; i < 5; i += 1) assert.equal((await closed.guard(req('10.0.0.3'))).allowed, true);
    const over = await closed.guard(req('10.0.0.3'));
    assert.equal(over.allowed, false);
    assert.equal(over.status, 429, 'over the limit is a 429, not the 503 of an outage');
  });
});
