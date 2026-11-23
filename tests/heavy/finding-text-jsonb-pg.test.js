// =============================================================================
// A NUL IN A FINDING, ON A REAL POSTGRES
// =============================================================================
// tests/finding-text-control-chars.test.js proves the text is cleaned and the
// worker ends a row once on a data error with a fake store. Only a real server
// shows that jsonb REALLY refuses `\u0000` and an unpaired surrogate (22P05), and
// that markDone now stores the same result. Control: the raw serialization of the
// same result is refused by the same statement. When no PostgreSQL 16+ can be
// started this says NOT CHECKED (GATETEST_REQUIRE_PG=1 turns that into a failure).
// =============================================================================

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { startLocalPg } = require('../helpers/pg-local');
const store = require('../../website/app/lib/scan-queue-store.js');
const { isDataError } = require('../../src/core/finding-text');
const { runMigrations } = require('../../website/app/lib/migrate/runner');
const { fromUrl } = require('../../website/app/lib/migrate/adapter');
const gate = require('../../website/app/lib/migrate/require-schema');

const MIGRATIONS = path.join(__dirname, '..', '..', 'website', 'migrations', 'schema');
const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# finding-text-jsonb-pg: ${skip}\n`);
const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

suite('finding text on a real PostgreSQL jsonb', () => {
  const { sql } = pg;
  after(() => { gate.useAdapterForTests(null); pg.stop(); });
  before(async () => {
    assert.equal((await runMigrations(fromUrl(pg.url), MIGRATIONS)).status, 'applied');
    gate.useAdapterForTests(fromUrl(pg.url));
    await store.ensureScanQueueTable(sql, { concurrency: 2 });
  });

  const dirty = { findings: [{ message: 'a\u0000b', evidence: 'x\ud800y', suggestion: 'k\u001bz' }] };

  it('control: jsonb refuses the raw serialization (22P05 or the unicode message)', async () => {
    let err = null;
    try { await sql`SELECT ${JSON.stringify(dirty)}::jsonb AS j`; } catch (e) { err = e; }
    assert.ok(err, 'the raw result must be refused');
    assert.equal(isDataError(err), true, String(err && err.message));
  });

  it('markDone stores a result holding NUL, a lone surrogate and ESC, once, on the first attempt', async () => {
    await store.enqueueScan({ eventId: 'nul-1', repository: 'o/nul', sha: 'b'.repeat(40), sql });
    const job = (await store.claimNextJobOutcome(sql, { concurrency: 2 })).job;
    assert.equal(job.attempts, 1);
    assert.deepEqual(await store.markDone(job.id, dirty, sql, { claim: store.claimOf(job) }), { updated: true, stale: false });
    const [row] = await sql`SELECT status, attempts, result_json FROM scan_queue WHERE id = ${job.id}`;
    assert.equal(row.status, 'done');
    assert.equal(row.attempts, 1);
    const f = (typeof row.result_json === 'string' ? JSON.parse(row.result_json) : row.result_json).findings[0];
    assert.equal(f.message, 'a�b');
    assert.equal(f.evidence, 'x�y');
    assert.equal(f.suggestion, 'kz');
  });
});
