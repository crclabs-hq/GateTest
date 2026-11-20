// =============================================================================
// scan_finding_ids ON A REAL POSTGRES (ADR-025 stage 1, migration schema/0006)
// =============================================================================
// The migration builds the table through the runner; ids written for one repository
// are invisible to another (tenant, host, repository scope); a repeat write adds no row;
// pruning drops only rows past retention. No PostgreSQL 16+: NOT CHECKED
// (GATETEST_REQUIRE_PG=1 fails it).
// =============================================================================

'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const { startLocalPg } = require('../helpers/pg-local');
const ROOT = path.resolve(__dirname, '..', '..');
const { runMigrations } = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'runner'));
const { fromUrl } = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'adapter'));
const gate = require(path.join(ROOT, 'website', 'app', 'lib', 'migrate', 'require-schema'));
const store = require(path.join(ROOT, 'website', 'app', 'lib', 'scan-finding-ids-store.js'));

const pg = startLocalPg();
const required = process.env.GATETEST_REQUIRE_PG === '1';
const skip = pg.available ? false : `NOT CHECKED: ${pg.reason}`;
if (skip) process.stdout.write(`# scan-finding-ids-pg: ${skip}\n`);
if (skip && required) { it('GATETEST_REQUIRE_PG=1 needs a local PostgreSQL', () => assert.fail(skip)); }

describe('scan_finding_ids on a real PostgreSQL', { skip }, () => {
  const sql = pg.available ? pg.sql : null;
  const SHA = 'c'.repeat(40);
  const scan = (repository, ids) => ({ host: 'gluecron', repository, sha: SHA, eventId: 'ev-1', prNumber: 5, trusted: true,
    findings: ids.map((findingId, i) => ({ findingId, rule: 'secrets:key', module: 'secrets', file: `src/${i}.js`, line: i + 1 })) });

  before(async () => {
    gate.useAdapterForTests(fromUrl(pg.url));
    const out = await runMigrations(fromUrl(pg.url), path.join(ROOT, 'website', 'migrations', 'schema'));
    assert.equal(out.current, true, JSON.stringify(out));
  });
  after(() => { gate.useAdapterForTests(null); if (pg.available) pg.stop(); });

  it('migration 0006 builds the table and its tenant index through the runner', async () => {
    assert.equal((await sql`SELECT to_regclass('public.scan_finding_ids') IS NOT NULL AS present`)[0].present, true);
    assert.equal((await sql`SELECT to_regclass('public.scan_finding_ids_tenant_repo_pr_idx') IS NOT NULL AS present`)[0].present, true);
  });

  it('writes and reads back one repository; repo A cannot read repo B ids (positive control first)', async () => {
    await store.recordFindingIds(sql, scan('Acme/Widgets', ['f1_' + 'a'.repeat(32), 'f1_' + 'b'.repeat(32)]));
    await store.recordFindingIds(sql, scan('other/gadgets', ['f1_' + 'c'.repeat(32)]));
    const own = await store.readFindingId(sql, { host: 'gluecron', repository: 'acme/widgets', findingId: 'f1_' + 'a'.repeat(32) });
    assert.equal(own.rule, 'secrets:key');
    assert.equal(own.prNumber, 5);
    assert.equal(own.trusted, true);
    assert.equal(await store.readFindingId(sql, { host: 'gluecron', repository: 'acme/widgets', findingId: 'f1_' + 'c'.repeat(32) }), null, 'B id is invisible to A');
    assert.equal(await store.readFindingId(sql, { host: 'gluecron', repository: 'other/gadgets', findingId: 'f1_' + 'a'.repeat(32) }), null, 'A id is invisible to B');
    assert.equal(await store.readFindingId(sql, { host: 'github', repository: 'acme/widgets', findingId: 'f1_' + 'a'.repeat(32) }), null, 'host is part of the scope');
    assert.equal((await store.listFindingIds(sql, { host: 'gluecron', repository: 'acme/widgets', prNumber: 5 })).length, 2);
  });

  it('a repeat write adds no row', async () => {
    const before = (await sql`SELECT COUNT(*)::int AS n FROM scan_finding_ids`)[0].n;
    await store.recordFindingIds(sql, scan('acme/widgets', ['f1_' + 'a'.repeat(32)]));
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM scan_finding_ids`)[0].n, before);
  });

  it('pruning drops rows past 120 days and keeps newer ones', async () => {
    await sql`UPDATE scan_finding_ids SET created_at = NOW() - interval '121 days' WHERE finding_id = ${'f1_' + 'b'.repeat(32)}`;
    assert.equal(await store.pruneFindingIds(sql), 1);
    assert.notEqual(await store.readFindingId(sql, { host: 'gluecron', repository: 'acme/widgets', findingId: 'f1_' + 'a'.repeat(32) }), null);
    assert.equal(await store.readFindingId(sql, { host: 'gluecron', repository: 'acme/widgets', findingId: 'f1_' + 'b'.repeat(32) }), null);
  });
});
