// =============================================================================
// THE AUDIT LOG ON THE REAL NEON CLIENT OVER A REAL POSTGRES
// =============================================================================
// Defect (2026-11-02): audit-log-store.js ran its SQL through `await
// sql.unsafe(text)`. In the Neon driver `sql.unsafe` only builds a raw FRAGMENT
// to embed in a tagged template; awaiting it sends nothing. So the table was
// never created, listEvents() and verifyChain() returned a fragment object, and
// the mock in tests/audit-log-store.test.js (which gave `.unsafe` an executing
// meaning) hid it. This test drives the store through the real Neon client and
// the HTTP shim over PostgreSQL 16+, so a statement that does not run is seen.
//   - control: an awaited sql.unsafe really executes nothing (the premise)
//   - the schema comes from the migration runner (ADR-003): before it ensure is not checked; record writes rows; list returns them, filtered
//   - the reader (the admin compliance snapshot behind /api/admin/compliance)
//     counts exactly the rows the store wrote and verifies their chain
//   - the other two schema scripts that used the same call (customer memory,
//     fix registry) create nothing and are not checked before the runner
//   - 20 concurrent recordEvent calls form one unbroken chain (writers serialise)
//   - verifyChain walks the rows it wrote and detects a tampered row
// GT_DB_DRIVER unset|neon runs the Neon client over the HTTP shim; GT_DB_DRIVER=pg
// runs the site's pg Pool: the same assertions on both drivers.
// No PostgreSQL 16+ installed: NOT CHECKED, never a pass; GATETEST_REQUIRE_PG=1 fails.
// =============================================================================

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..', '..');
const { runMigrations } = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'runner'));
const { fromUrl } = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'adapter'));
const gate = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'require-schema'));
const MIGRATIONS = path.join(ROOT, 'website', 'migrations', 'schema');
const { startLocalPg } = require('../helpers/pg-local');
const { startDbFixture, driverMode } = require('../helpers/db-driver-mode');

const pg = startLocalPg();
const skip = pg.available ? false : `not checked: ${pg.reason}`;
if (skip) process.stdout.write(`# audit-log-store-neon-pg: ${skip}\n`);

const required = process.env.GATETEST_REQUIRE_PG === '1';
const suite = !skip
  ? describe
  : (name) => (required
    ? it(name, () => { assert.fail(`GATETEST_REQUIRE_PG=1 but ${skip}`); })
    : it(name, { skip }, () => {}));

suite('audit log store on the selected driver', () => {
  let fixture;
  let sql;
  const store = require(path.join(__dirname, '..', '..', 'website', 'app', 'lib', 'audit-log-store.js'));

  const tableExists = async () => {
    const r = await sql`SELECT to_regclass('public.audit_log') IS NOT NULL AS present`;
    return r[0].present;
  };

  before(async () => {
    fixture = await startDbFixture(pg, driverMode());
    sql = fixture.sql();
  });

  after(async () => {
    gate.useAdapterForTests(null);
    if (fixture) await fixture.stop();
    pg.stop();
  });

  it('control: an awaited sql.unsafe executes nothing, so it cannot create a table', async () => {
    await sql.unsafe('CREATE TABLE unsafe_probe (id int)');
    const r = await sql`SELECT to_regclass('public.unsafe_probe') IS NOT NULL AS present`;
    assert.equal(r[0].present, false);
  });

  it('customer memory and the fix registry (converted, ADR-003 stage 3) create nothing and say so', async () => {
    const { loadControl } = require('../control-harness');
    const { ensureMemoryTable } = loadControl('app/lib/customer-memory.ts', { 'lib/db.ts': { getDb: () => sql } });
    // No migration ledger in this database and no DATABASE_URL: both stores must be not checked, never create.
    await assert.rejects(() => ensureMemoryTable(), (e) => e.code === 'schema_not_checked');
    await assert.rejects(
      () => require(path.join(__dirname, '..', '..', 'website', 'app', 'lib', 'fix-registry-store.js')).ensureTable(sql),
      (e) => e.code === 'schema_not_checked',
    );
    const r = await sql`SELECT to_regclass('public.customer_memory') IS NOT NULL AS m, to_regclass('public.fix_registry') IS NOT NULL AS f`;
    assert.deepEqual(r[0], { m: false, f: false });
  });

  it('before migrations ensureAuditTable is not checked and creates nothing (control)', async () => {
    assert.equal(await tableExists(), false, 'premise: no table yet');
    await assert.rejects(() => store.ensureAuditTable(sql), (e) => e.code === 'schema_not_checked');
    await assert.rejects(() => store.recordEvent(sql, { actor: 'a', action: 'x', resourceType: 'r', resourceId: '1' }), (e) => e.code === 'schema_not_checked');
    assert.equal(await tableExists(), false);
  });

  it('after the runner built the schema, ensureAuditTable passes (repeatably) and the table exists', async () => {
    assert.equal((await runMigrations(fromUrl(pg.url), MIGRATIONS)).status, 'applied');
    gate.useAdapterForTests(fromUrl(pg.url));
    await store.ensureAuditTable(sql);
    await store.ensureAuditTable(sql);
    assert.equal(await tableExists(), true);
  });

  it('record then list returns the rows written, newest first, filters applied', async () => {
    const a = await store.recordEvent(sql, { actor: 'alice', action: 'scan.started', resourceType: 'scan', resourceId: 's1', metadata: { n: 1 } });
    const b = await store.recordEvent(sql, { actor: 'bob', action: 'fix.applied', resourceType: 'fix', resourceId: 'f1', metadata: { n: 2 } });
    assert.ok(a.id && b.id && b.id !== a.id);
    const all = await store.listEvents(sql);
    assert.ok(Array.isArray(all), 'listEvents must return an array of rows');
    assert.deepEqual(all.map((r) => r.actor), ['bob', 'alice']);
    assert.deepEqual(all[1].metadata, { n: 1 });
    const onlyAlice = await store.listEvents(sql, { actor: 'alice' });
    assert.deepEqual(onlyAlice.map((r) => r.resource_id), ['s1']);
    const byResource = await store.listEvents(sql, { resourceType: 'fix', resourceId: 'f1', since: '2000-01-01T00:00:00Z', limit: 5 });
    assert.deepEqual(byResource.map((r) => r.actor), ['bob']);
    assert.deepEqual(await store.listEvents(sql, { actor: 'nobody' }), []);
  });

  it('verifyChain walks the written rows, from 1 and from the middle', async () => {
    const full = await store.verifyChain(sql);
    assert.deepEqual(full, { ok: true, rowsChecked: 2 });
    const part = await store.verifyChain(sql, { fromId: 2 });
    assert.deepEqual(part, { ok: true, rowsChecked: 1 });
  });

  it('verifyChain detects a tampered row', async () => {
    await sql`UPDATE audit_log SET actor = 'mallory' WHERE actor = 'alice'`;
    const r = await store.verifyChain(sql);
    assert.equal(r.ok, false);
    assert.match(r.reason, /row_hash/);
  });

  it('the compliance snapshot (admin reader) sees the rows the store wrote', async () => {
    const { loadControl } = require('../control-harness');
    const { buildComplianceSnapshot } = loadControl('app/lib/compliance-status.ts', { 'lib/db.ts': { getDb: () => sql } });
    const before = await buildComplianceSnapshot();
    assert.equal(before.schemaPresent.audit_log, true);
    assert.equal(before.audit.totalEvents, 2);
    assert.equal(before.audit.countsNotCheckedReason, null);
    assert.equal(before.audit.chainOk, false, 'the tampered row from the previous test must show as a broken chain');
    await sql`UPDATE audit_log SET actor = 'alice' WHERE actor = 'mallory'`;
    await store.recordEvent(sql, { actor: 'carol', action: 'scan.done', resourceType: 'scan', resourceId: 's2' });
    const after = await buildComplianceSnapshot();
    assert.equal(after.audit.totalEvents, 3);
    assert.equal(after.audit.last24Hours, 3);
    assert.equal(after.audit.distinctActorsLast30Days, 3);
    assert.equal(after.audit.chainOk, true);
  });

  it('20 concurrent recordEvent calls keep one unbroken chain', async () => {
    await sql`TRUNCATE audit_log`;
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => store.recordEvent(sql, {
      actor: `w${i}`, action: 'race.write', resourceType: 'race', resourceId: `r${i}`, metadata: { i },
    })));
    assert.equal(new Set(results.map((r) => r.id)).size, 20);
    const rows = await sql`SELECT id, prev_hash, row_hash FROM audit_log ORDER BY id ASC`;
    assert.equal(rows.length, 20);
    assert.equal(rows[0].prev_hash, store.GENESIS_HASH);
    for (let k = 1; k < rows.length; k += 1) {
      assert.equal(rows[k].prev_hash, rows[k - 1].row_hash, `row ${rows[k].id} forks off its predecessor`);
    }
    assert.deepEqual(await store.verifyChain(sql), { ok: true, rowsChecked: 20 });
  });

  it('recordEventSafe reports a real write (returns the row, not null)', async () => {
    const r = await store.recordEventSafe(sql, { actor: 'system', action: 'x.y', resourceType: 't', resourceId: 'i' });
    assert.ok(r && r.rowHash);
  });
});
