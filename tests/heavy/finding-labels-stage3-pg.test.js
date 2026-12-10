'use strict';
// Real PostgreSQL 16 proof for ADR-025 Stage 3 shadow aggregation & FP class queue (GT-F.223).
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const [crypto, fs, os, path, { spawnSync }] = ['node:crypto', 'node:fs', 'node:os', 'node:path', 'node:child_process'].map(require);
const { startLocalPg } = require('../helpers/pg-local');
const ROOT = path.resolve(__dirname, '..', '..');
const MIGRATIONS = path.join(ROOT, 'website', 'migrations', 'schema');
const [PRECISION_CLI, QUEUE_CLI] = ['generate-label-precision.js', 'generate-fp-class-queue.js'].map((f) => path.join(ROOT, 'scripts', f));
const [{ runMigrations }, { fromUrl }, gate, { createSql, closePools }, idStore, labelsStore] = [
  'migrate/runner', 'migrate/adapter', 'migrate/require-schema', 'db-driver', 'scan-finding-ids-store', 'finding-labels-store',
].map((f) => require(path.join(ROOT, 'website', 'app', 'lib', f)));
const { buildShadowPrecisionReport } = require(PRECISION_CLI);
const { buildFpClassQueueReport } = require(QUEUE_CLI);

const pg = startLocalPg();
const skip = pg.available ? false : `NOT CHECKED: ${pg.reason}`;
if (skip) process.stdout.write(`# finding-labels-stage3-pg: ${skip}\n`);
if (skip && process.env.GATETEST_REQUIRE_PG === '1') it('GATETEST_REQUIRE_PG=1 needs PostgreSQL 16+', () => assert.fail(skip));

describe('ADR-025 Stage 3 shadow aggregator on real PostgreSQL 16', { skip }, () => {
  const [SHA, EMITTED] = ['c'.repeat(40), '2026-12-01T12:00:00Z'];
  const fid = (s) => `f1_${crypto.createHash('sha256').update(s).digest('hex').slice(0, 32)}`;
  let tmpMigDir = null;
  before(async () => { gate.useAdapterForTests(fromUrl(pg.url)); assert.equal((await runMigrations(fromUrl(pg.url), MIGRATIONS)).current, true); });
  after(async () => { gate.useAdapterForTests(null); if (tmpMigDir) fs.rmSync(tmpMigDir, { recursive: true, force: true }); await closePools(); if (pg.available) pg.stop(); });

  it('aggregates joined DB labels, preserves 0.25x weight, enforces protected queue, and fails closed on limit truncation', async () => {
    const sql = pg.sql;
    for (const [windowDays, limit] of [[0, 10], [366, 10], [90, 0], [90, 100001], ['abc', 10]]) {
      await assert.rejects(() => labelsStore.listLabelsForShadowAggregation(sql, { windowDays, limit }), RangeError);
    }
    for (let o = 0; o < 8; o += 1) {
      const repo = `org${o}/svc`;
      const lintIds = Array.from({ length: 3 }, (_, j) => fid(`${repo}-l-${j}`));
      const secIds = Array.from({ length: 5 }, (_, j) => fid(`${repo}-s-${j}`));
      await idStore.recordFindingIds(sql, { host: 'github', repository: repo, sha: SHA, prNumber: 1, trusted: true, findings: lintIds.map((findingId, j) => ({ findingId, rule: 'lint:pg-noisy', module: 'quality', file: `src/l${j}.js`, line: 10 + j })) });
      await idStore.recordFindingIds(sql, { host: 'github', repository: repo, sha: SHA, prNumber: 2, trusted: false, findings: secIds.map((findingId, j) => ({ findingId, rule: 'secrets:pg-key', module: 'secrets', file: `src/s${j}.js`, line: 30 + j })) });
      await labelsStore.recordFindingLabels(sql, { host: 'github', repository: repo, prNumber: 1, mergeSha: SHA, emittedAt: EMITTED, labels: lintIds.map((findingId) => ({ findingId, label: 'fp', evidence: 'gatetestignore' })) });
      await labelsStore.recordFindingLabels(sql, { host: 'github', repository: repo, prNumber: 2, mergeSha: SHA, emittedAt: EMITTED, labels: secIds.map((findingId) => ({ findingId, label: 'fp', evidence: 'inline-marker:secrets-ok' })) });
    }
    const { rows: dbRows, truncated } = await labelsStore.listLabelsForShadowAggregation(sql, { windowDays: 90, limit: 1000 });
    assert.deepEqual([dbRows.length, truncated], [64, false]);
    assert.equal(dbRows.filter((r) => r.ruleId === 'secrets:pg-key').every((r) => r.moduleId === 'secrets' && r.trusted === false && Number(r.weight) === 0.25), true);

    const cut = await labelsStore.listLabelsForShadowAggregation(sql, { windowDays: 90, limit: 5 });
    assert.deepEqual([cut.rows.length, cut.truncated], [5, true]);

    const env = { ...process.env, DATABASE_URL: pg.url, GATETEST_DB_DRIVER: 'pg' };
    const [pCli, qCli] = [PRECISION_CLI, QUEUE_CLI].map((c) => spawnSync(process.execPath, [c, '--from-db', '--json'], { encoding: 'utf8', env, timeout: 20000 }));
    assert.deepEqual([pCli.status, qCli.status], [0, 0], `${pCli.stderr}\n${qCli.stderr}`);
    for (const report of [buildShadowPrecisionReport(dbRows), JSON.parse(pCli.stdout)]) {
      assert.deepEqual(report.shadowDemotionCandidates.map((r) => r.ruleId), ['lint:pg-noisy']);
      assert.deepEqual(report.humanReviewQueue.map((r) => r.ruleId), ['secrets:pg-key']);
      const sec = report.humanReviewQueue[0];
      assert.deepEqual([sec.action, sec.recommendedStanding, sec.weightedFp, sec.effectiveN, sec.untrustedLabels], ['queue_human_review', null, 10, 10, 40]);
      assert.deepEqual([report.shadowDemotionCandidates[0].weightedFp, report.shadowDemotionCandidates[0].effectiveN], [12, 12]);
    }
    for (const q of [buildFpClassQueueReport(dbRows), JSON.parse(qCli.stdout)]) {
      const secQ = q.queue.find((i) => i.ruleId === 'secrets:pg-key');
      assert.deepEqual([secQ.reviewLane, secQ.autoDemoteAllowed, secQ.weightedFp, secQ.untrustedLabels], ['human-review-required', false, 10, 40]);
    }
    for (const c of [PRECISION_CLI, QUEUE_CLI]) {
      const truncRes = spawnSync(process.execPath, [c, '--from-db', '--limit', '5', '--json'], { encoding: 'utf8', env, timeout: 20000 });
      assert.deepEqual([truncRes.status, JSON.parse(truncRes.stderr).reason], [2, 'label_window_truncated']);
    }
  });

  it('fails closed with schema_not_checked (and CLI exit 2) when DB is migrated only through 0016', async () => {
    assert.equal((await pg.runScript('CREATE DATABASE labels_stage3_behind;')).code, 0);
    tmpMigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mig16-s3-'));
    for (const f of fs.readdirSync(MIGRATIONS).filter((n) => /^\d{4}_.+\.sql$/.test(n) && Number(n.slice(0, 4)) <= 16)) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(tmpMigDir, f));
    const behindUrl = pg.urlFor('labels_stage3_behind');
    const behindAdapter = fromUrl(behindUrl, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
    assert.equal((await runMigrations(behindAdapter, tmpMigDir)).status, 'applied');
    gate.useAdapterForTests(behindAdapter);
    try {
      const behindSql = createSql(behindUrl, {}, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
      await assert.rejects(() => labelsStore.listLabelsForShadowAggregation(behindSql), (err) => err && err.code === 'schema_not_checked');
      const cliRes = spawnSync(process.execPath, [PRECISION_CLI, '--from-db', '--json'], { encoding: 'utf8', env: { ...process.env, DATABASE_URL: behindUrl, GATETEST_DB_DRIVER: 'pg' }, timeout: 20000 });
      assert.deepEqual([cliRes.status, JSON.parse(cliRes.stderr).reason], [2, 'schema_not_checked']);
    } finally { gate.useAdapterForTests(fromUrl(pg.url)); }
  });
});
