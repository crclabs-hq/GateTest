'use strict';
// Real PostgreSQL 16 proof for finding_labels & /api/events/labels (ADR-025 stage 2, migration 0017).
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startLocalPg } = require('../helpers/pg-local');

const ROOT = path.resolve(__dirname, '..', '..');
const MIGRATIONS = path.join(ROOT, 'website', 'migrations', 'schema');
const LIB = (f) => require(path.join(ROOT, 'website', 'app', 'lib', f));
const { runMigrations } = LIB('migrate/runner');
const { fromUrl } = LIB('migrate/adapter');
const gate = LIB('migrate/require-schema');
const { createSql, closePools } = LIB('db-driver');
const idStore = LIB('scan-finding-ids-store');
const labelsStore = LIB('finding-labels-store');
const { processLabelBatch } = LIB('events-labels');

const pg = startLocalPg();
const skip = pg.available ? false : `NOT CHECKED: ${pg.reason}`;
if (skip) process.stdout.write(`# finding-labels-pg: ${skip}\n`);
if (skip && process.env.GATETEST_REQUIRE_PG === '1') it('GATETEST_REQUIRE_PG=1 needs PostgreSQL 16+', () => assert.fail(skip));

describe('finding_labels intake and storage on real PostgreSQL', { skip }, () => {
  const SECRET = 'pg-test-emitter-secret-0123456789';
  const ENV = { MERJAX_EMITTER_SECRET: SECRET };
  const SHA = 'a'.repeat(40);
  const EMITTED = '2026-11-20T10:00:00Z';
  const NOW = () => Date.parse('2026-11-20T10:00:30Z');
  const post = (obj, dbSql = pg.sql) => {
    const raw = JSON.stringify(obj);
    const sig = `sha256=${crypto.createHmac('sha256', SECRET).update(raw).digest('hex')}`;
    return processLabelBatch({ rawBody: raw, signatureHeader: sig, env: ENV, sql: dbSql, labelsStore, now: NOW });
  };
  let tmpMigDir = null;

  before(async () => {
    gate.useAdapterForTests(fromUrl(pg.url));
    assert.equal((await runMigrations(fromUrl(pg.url), MIGRATIONS)).current, true);
  });
  after(async () => {
    gate.useAdapterForTests(null);
    if (tmpMigDir) fs.rmSync(tmpMigDir, { recursive: true, force: true });
    await closePools();
    if (pg.available) pg.stop();
  });

  it('applies 0017, writes once, dedupes repeats, blocks cross-repo ids (422 + reject), scales untrusted 0.25x, and prunes', async () => {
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
    const first = await post(batch);
    assert.deepEqual([first.status, first.body], [202, { accepted: 2, duplicates: 0, total: 2 }]);
    const repeat = await post(batch);
    assert.deepEqual([repeat.status, repeat.body], [200, { duplicate: true, accepted: 0, duplicates: 2, total: 2 }]);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM finding_labels`)[0].n, 2);

    const cross = await post({ ...batch, repository: 'other/repo-b', labels: [{ findingId: idA1, label: 'tp', evidence: 'fix-touched-line' }] });
    assert.deepEqual([cross.status, cross.body.error], [422, 'unknown_finding_id']);
    assert.equal((await sql`SELECT COUNT(*)::int AS n FROM finding_labels`)[0].n, 2);
    assert.deepEqual(await sql`SELECT tenant, reason FROM finding_label_rejects`, [{ tenant: 'other', reason: 'unknown_finding_id' }]);

    assert.equal((await post({ ...batch, labels: [{ findingId: idUn, label: 'tp', evidence: 'fix-touched-line' }] })).status, 202);
    const tRow = (await labelsStore.listFindingLabels(sql, { host: 'github', repository: 'acme/repo-a', findingId: idA1 }))[0];
    const uRow = (await labelsStore.listFindingLabels(sql, { host: 'github', repository: 'acme/repo-a', findingId: idUn }))[0];
    assert.deepEqual([Number(tRow.weight), Number(uRow.weight)], [1, 0.25]);
    assert.deepEqual([await labelsStore.pruneFindingLabels(sql, 400), await labelsStore.pruneLabelRejects(sql, 30)], [0, 0]);
  });

  it('returns 503 not_checked when DB is migrated only through 0016', async () => {
    assert.equal((await pg.runScript('CREATE DATABASE labels_behind;')).code, 0);
    tmpMigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mig16-'));
    for (const f of fs.readdirSync(MIGRATIONS).filter((n) => /^\d{4}_.+\.sql$/.test(n) && Number(n.slice(0, 4)) <= 16)) {
      fs.copyFileSync(path.join(MIGRATIONS, f), path.join(tmpMigDir, f));
    }
    const behindUrl = pg.urlFor('labels_behind');
    const behindAdapter = fromUrl(behindUrl, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
    assert.equal((await runMigrations(behindAdapter, tmpMigDir)).status, 'applied');
    gate.useAdapterForTests(behindAdapter);
    try {
      const behindSql = createSql(behindUrl, {}, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
      const res = await post({
        schemaVersion: 1, host: 'github', repository: 'acme/repo-a', mergeSha: SHA, emittedAt: EMITTED,
        labels: [{ findingId: `f1_${'9'.repeat(32)}`, label: 'tp', evidence: 'fix-touched-line' }],
      }, behindSql);
      assert.deepEqual([res.status, res.body.error, res.body.reason], [503, 'not_checked', 'schema_behind']);
    } finally { gate.useAdapterForTests(fromUrl(pg.url)); }
  });
});
