'use strict';
// Real PostgreSQL 16 proof for finding_labels & /api/events/labels (ADR-025 stage 2, migration 0017).
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const [crypto, fs, os, path] = ['node:crypto', 'node:fs', 'node:os', 'node:path'].map(require);
const { startLocalPg } = require('../helpers/pg-local');
const ROOT = path.resolve(__dirname, '..', '..');
const MIGRATIONS = path.join(ROOT, 'website', 'migrations', 'schema');
const [{ runMigrations }, { fromUrl }, gate, { createSql, closePools }, idStore, labelsStore, { processLabelBatch }] = [
  'migrate/runner', 'migrate/adapter', 'migrate/require-schema', 'db-driver',
  'scan-finding-ids-store', 'finding-labels-store', 'events-labels',
].map((f) => require(path.join(ROOT, 'website', 'app', 'lib', f)));

const pg = startLocalPg();
const skip = pg.available ? false : `NOT CHECKED: ${pg.reason}`;
if (skip) process.stdout.write(`# finding-labels-pg: ${skip}\n`);
if (skip && process.env.GATETEST_REQUIRE_PG === '1') it('GATETEST_REQUIRE_PG=1 needs PostgreSQL 16+', () => assert.fail(skip));

describe('finding_labels intake and storage on real PostgreSQL', { skip }, () => {
  const SECRET = 'pg-test-emitter-secret-0123456789';
  const [ENV, SHA, EMITTED, NOW] = [{ MERJAX_EMITTER_SECRET: SECRET }, 'a'.repeat(40), '2026-11-20T10:00:00Z', () => Date.parse('2026-11-20T10:00:30Z')];
  const post = (obj, dbSql = pg.sql) => {
    const raw = JSON.stringify(obj);
    return processLabelBatch({ rawBody: raw, signatureHeader: `sha256=${crypto.createHmac('sha256', SECRET).update(raw).digest('hex')}`, env: ENV, sql: dbSql, labelsStore, now: NOW });
  };
  let tmpMigDir = null;
  before(async () => { gate.useAdapterForTests(fromUrl(pg.url)); assert.equal((await runMigrations(fromUrl(pg.url), MIGRATIONS)).current, true); });
  after(async () => { gate.useAdapterForTests(null); if (tmpMigDir) fs.rmSync(tmpMigDir, { recursive: true, force: true }); await closePools(); if (pg.available) pg.stop(); });

  it('applies 0017, enforces prNumber/date/cross-repo guards, writes ADR-025 weights, and validates/runs prune', async () => {
    const sql = pg.sql;
    for (const obj of ['public.finding_labels', 'public.finding_label_rejects', 'public.finding_labels_tenant_received_idx', 'public.finding_labels_finding_id_idx', 'public.finding_label_rejects_received_idx']) {
      assert.equal((await sql`SELECT to_regclass(${obj}) IS NOT NULL AS ok`)[0].ok, true, obj);
    }
    const [idA1, idA2, idUn] = ['1', '2', '3'].map((c) => `f1_${c.repeat(32)}`);
    await idStore.recordFindingIds(sql, {
      host: 'github', repository: 'acme/repo-a', sha: SHA, prNumber: 10, trusted: true,
      findings: [
        { findingId: idA1, rule: 'secrets:key', module: 'secrets', file: 'src/a.js', line: 10 },
        { findingId: idA2, rule: 'secrets:key', module: 'secrets', file: 'src/b.js', line: 20 },
      ],
    });
    await idStore.recordFindingIds(sql, {
      host: 'github', repository: 'acme/repo-a', sha: SHA, prNumber: 11, trusted: false,
      findings: [{ findingId: idUn, rule: 'secrets:key', module: 'secrets', file: 'src/c.js', line: 30 }],
    });
    const batch = {
      schemaVersion: 1, host: 'github', repository: 'acme/repo-a', prNumber: 10, mergeSha: SHA, emittedAt: EMITTED,
      labels: [
        { findingId: idA1, rule: 'secrets:key', file: 'src/a.js', line: 10, label: 'tp', evidence: 'fix-touched-line', reason: 'line-changed' },
        { findingId: idA2, label: 'fp', evidence: 'inline-marker:secrets-ok' },
      ],
    };
    const [first, repeat] = [await post(batch), await post(batch)];
    assert.deepEqual([first.status, first.body], [202, { accepted: 2, duplicates: 0, total: 2 }]);
    assert.deepEqual([repeat.status, repeat.body], [200, { duplicate: true, accepted: 0, duplicates: 2, total: 2 }]);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM finding_labels`)[0].n, 2);

    const cross = await post({ ...batch, repository: 'other/repo-b', labels: [{ findingId: idA1, label: 'tp', evidence: 'fix-touched-line' }] });
    const badPr = await post({ ...batch, prNumber: 999, labels: [{ findingId: idA1, label: 'tp', evidence: 'fix-touched-line' }] });
    const badDt = await post({ ...batch, emittedAt: '2026-02-31T10:00:00Z' });
    assert.deepEqual([cross.status, cross.body.error, badPr.status, badPr.body.error, badDt.status], [422, 'unknown_finding_id', 422, 'finding_mismatch', 400]);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM finding_labels`)[0].n, 2);
    assert.deepEqual(await sql`SELECT tenant, reason FROM finding_label_rejects ORDER BY id`, [
      { tenant: 'other', reason: 'unknown_finding_id' }, { tenant: 'acme', reason: 'finding_mismatch' }, { tenant: 'acme', reason: 'schema_invalid' },
    ]);

    const unRes = await post({ ...batch, prNumber: 11, labels: [
      { findingId: idUn, label: 'tp', evidence: 'fix-touched-line' },
      { findingId: idUn, label: 'fp', evidence: 'inline-marker:secrets-ok' },
    ] });
    assert.deepEqual([unRes.status, unRes.body.accepted], [202, 2]);
    const rows = await labelsStore.listFindingLabels(sql, { host: 'github', repository: 'acme/repo-a' });
    const wOf = (fid, ev) => Number(rows.find((r) => r.findingId === fid && r.evidence === ev).weight);
    assert.deepEqual([wOf(idA1, 'fix-touched-line'), wOf(idA2, 'inline-marker:secrets-ok'), wOf(idUn, 'fix-touched-line'), wOf(idUn, 'inline-marker:secrets-ok')], [1, 0.5, 1, 0.25]);

    for (const bad of [0, -5, 'abc', NaN]) {
      await assert.rejects(() => labelsStore.pruneFindingLabels(sql, bad), RangeError);
      await assert.rejects(() => labelsStore.pruneLabelRejects(sql, bad), RangeError);
    }
    assert.deepEqual([(await sql`SELECT COUNT(*)::int AS n FROM finding_labels`)[0].n, (await sql`SELECT COUNT(*)::int AS n FROM finding_label_rejects`)[0].n], [4, 3]);
    assert.deepEqual([await labelsStore.pruneFindingLabels(sql, 400), await labelsStore.pruneLabelRejects(sql, 30)], [0, 0]);
    await sql`UPDATE finding_labels SET received_at = NOW() - INTERVAL '401 days' WHERE finding_id = ${idA1}`;
    await sql`UPDATE finding_label_rejects SET received_at = NOW() - INTERVAL '31 days' WHERE reason = 'unknown_finding_id'`;
    assert.deepEqual([await labelsStore.pruneFindingLabels(sql, 400), await labelsStore.pruneLabelRejects(sql, 30)], [1, 1]);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM finding_labels`)[0].n, 3);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM finding_label_rejects`)[0].n, 2);
  });

  it('returns 503 not_checked when DB is migrated only through 0016', async () => {
    assert.equal((await pg.runScript('CREATE DATABASE labels_behind;')).code, 0);
    tmpMigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mig16-'));
    for (const f of fs.readdirSync(MIGRATIONS).filter((n) => /^\d{4}_.+\.sql$/.test(n) && Number(n.slice(0, 4)) <= 16)) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(tmpMigDir, f));
    const behindUrl = pg.urlFor('labels_behind');
    const behindAdapter = fromUrl(behindUrl, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
    assert.equal((await runMigrations(behindAdapter, tmpMigDir)).status, 'applied');
    gate.useAdapterForTests(behindAdapter);
    try {
      const behindSql = createSql(behindUrl, {}, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
      const res = await post({ schemaVersion: 1, host: 'github', repository: 'acme/repo-a', mergeSha: SHA, emittedAt: EMITTED, labels: [{ findingId: `f1_${'9'.repeat(32)}`, label: 'tp', evidence: 'fix-touched-line' }] }, behindSql);
      assert.deepEqual([res.status, res.body.error, res.body.reason], [503, 'not_checked', 'schema_behind']);
    } finally { gate.useAdapterForTests(fromUrl(pg.url)); }
  });
});
