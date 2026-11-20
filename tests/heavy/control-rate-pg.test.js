// =============================================================================
// CONTROL-PLANE RATE LIMITS ON A REAL POSTGRES (ADR-015 A29, GT-F.208)
// =============================================================================
// tests/control-rate.test.js proves the routes against a fake counter. This runs
// the real limiters (website/app/lib/control/rate.ts) over a throwaway
// PostgreSQL: the 31st call in a minute is refused by the real upsert, two
// limiter instances (two processes) share one count, and an unreadable store
// (a dropped table) REFUSES and never admits.
// Without PostgreSQL 16+ the suite says NOT CHECKED; GATETEST_REQUIRE_PG=1
// turns that into a failure.
// =============================================================================

'use strict';

const { describe, it, after, before } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startLocalPg } = require('../helpers/pg-local');
const { loadControl } = require('../control-harness');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const gate = require('../../website/app/lib/migrate/require-schema');

const MIGRATIONS = path.join(__dirname, '..', '..', 'website', 'migrations', 'schema');
const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# control-rate-pg: ${skip}\n`);
const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); }) : it(name, { skip }, () => {}));

suite('control-plane limiters on a real PostgreSQL', () => {
  const { makeControlRate } = loadControl('app/lib/control/rate.ts');
  const make = () => makeControlRate({ getSql: () => pg.sql });
  const origWarn = console.warn;
  before(async () => {
    assert.equal((await runMigrations(fromUrl(pg.url), MIGRATIONS)).status, 'applied');
    gate.useAdapterForTests(fromUrl(pg.url));
    console.warn = () => {};
  });
  after(() => { console.warn = origWarn; gate.useAdapterForTests(null); pg.stop(); });

  it('30 searches pass and the 31st is a 429 with a retry time (control: another session is untouched)', async () => {
    const enforce = make();
    for (let i = 1; i <= 30; i += 1) assert.equal(await enforce('search', 'session:pg-a'), null, `call ${i}`);
    const over = await enforce('search', 'session:pg-a');
    assert.equal(over.status, 429);
    assert.ok(over.body.retryAfter >= 1);
    assert.equal(await enforce('search', 'session:pg-b'), null);
    assert.equal(await enforce('action', 'session:pg-a'), null, 'actions count apart from search');
  });

  it('two limiter instances share one count, concurrently: exactly 30 of 40 are admitted', async () => {
    const a = make();
    const b = make();
    const hits = [];
    for (let i = 0; i < 20; i += 1) hits.push(a('search', 'session:pg-shared'), b('search', 'session:pg-shared'));
    const admitted = (await Promise.all(hits)).filter((r) => r === null).length;
    assert.equal(admitted, 30);
  });

  it('an unreadable store refuses: with the counter table gone, a call is 503 not_checked, never allowed', async () => {
    await pg.sql`ALTER TABLE rate_limit_windows RENAME TO rate_limit_windows_away`;
    try {
      const r = await make()('search', 'session:pg-down');
      assert.equal(r.status, 503);
      assert.equal(r.body.state, 'not_checked');
    } finally {
      await pg.sql`ALTER TABLE rate_limit_windows_away RENAME TO rate_limit_windows`;
    }
    assert.equal(await make()('search', 'session:pg-back'), null, 'control: the restored table counts again');
  });
});
