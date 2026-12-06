'use strict';

// Control-pair tests for GT-S.21 per-scan cost metering (positive + negative + real PG).
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const schemaLedger = require('./helpers/schema-ledger');
const { startLocalPg } = require('./helpers/pg-local');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const gate = require('../website/app/lib/migrate/require-schema');
const Meter = require('../website/app/lib/scan-cost-meter');
const Ledger = require('../website/app/lib/usage-ledger');

const ROOT = path.resolve(__dirname, '..');
const MIGRATIONS_DIR = path.join(ROOT, 'website', 'migrations', 'schema');
const NOW = new Date('2026-12-04T12:00:00.000Z');

function createScanCostFakeSql(initialRows = []) {
  const rows = [...initialRows];
  const queries = [];
  let nextId = rows.length + 1;

  const sql = (strings, ...values) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    queries.push({ text, values });
    if (/^INSERT INTO usage_events/i.test(text)) {
      const [occurredAt, accountKey, surface, repo, suite, , , , , , , usdEst, , , scanId, tier, srcId, cpu, wall, bytes, aiUsd] = values;
      if (srcId && rows.some((r) => r.account_key === accountKey && r.source_event_id === srcId)) return Promise.resolve([]);
      const id = nextId++;
      rows.push({
        id, occurred_at: occurredAt || NOW.toISOString(), account_key: accountKey, surface, repo, suite,
        usd_estimated: usdEst, scan_id: scanId, tier, source_event_id: srcId,
        cpu_seconds: cpu, wall_ms: wall, bytes_read: bytes, ai_cost_usd: aiUsd,
      });
      return Promise.resolve([{ id }]);
    }
    if (/^SELECT/i.test(text) && /FROM usage_events/i.test(text) && /GROUP BY/i.test(text)) {
      const [fromIso, toIso, tierFilter] = values;
      const fromMs = Date.parse(fromIso);
      const toMs = Date.parse(toIso);
      const matched = rows.filter((r) => {
        const hasCost = r.cpu_seconds != null || r.wall_ms != null || r.bytes_read != null || r.ai_cost_usd != null;
        const ts = Date.parse(r.occurred_at);
        return hasCost && ts >= fromMs && ts <= toMs && (!tierFilter || String(r.tier || '').toLowerCase() === tierFilter);
      });
      const byTier = new Map();
      for (const r of matched) {
        const key = (r.tier || 'unknown').toLowerCase();
        byTier.set(key, [...(byTier.get(key) || []), r]);
      }
      return Promise.resolve([...byTier.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([tier, list]) => {
        const walls = list.map((r) => Number(r.wall_ms) || 0).sort((a, b) => a - b);
        const sum = (fn) => list.reduce((s, r) => s + fn(r), 0);
        const cpuSum = sum((r) => Number(r.cpu_seconds) || 0);
        const wallSum = walls.reduce((s, v) => s + v, 0);
        return {
          tier, scan_count: list.length, total_cpu_seconds: cpuSum, avg_cpu_seconds: cpuSum / list.length,
          avg_wall_ms: wallSum / list.length, p95_wall_ms: Meter.percentile95(walls),
          max_wall_ms: walls[walls.length - 1], total_bytes_read: sum((r) => Number(r.bytes_read) || 0),
          total_ai_cost_usd: sum((r) => Math.round((Number(r.ai_cost_usd) || 0) * 1e6)) / 1e6,
        };
      }));
    }
    return Promise.reject(new Error(`unexpected query: ${text}`));
  };
  sql.rows = rows;
  sql.queries = queries;
  return sql;
}

describe('GT-S.21: startScanCostMeter (positive control 1)', () => {
  it('measures real CPU work, wall time, bytes read, and exact micro-dollar AI USD', () => {
    const meter = Meter.startScanCostMeter({ scanId: 'scan-real-1', tier: 'Pro' });
    let digest = 'seed';
    for (let i = 0; i < 400; i += 1) digest = crypto.createHash('sha256').update(digest).digest('hex');
    assert.equal(digest.length, 64);
    assert.equal(meter.addBytesRead(4096), 4096);
    assert.equal(meter.addBytesRead(8192), 12288);
    assert.equal(meter.addAiCostUsd(0.01), 0.01);
    assert.equal(meter.addAiCostUsd(0.02), 0.03);

    const out = meter.finish();
    assert.deepEqual([out.scanId, out.tier, out.bytesRead, out.aiCostUsd, out.totalCostUsd], ['scan-real-1', 'pro', 12288, 0.03, 0.03]);
    assert.ok(Number.isFinite(out.cpuSeconds) && out.cpuSeconds >= 0 && Number.isFinite(out.wallMs) && out.wallMs > 0);
    assert.deepEqual(meter.finish(), out);
    assert.throws(() => meter.addBytesRead(1), /already finished/);
    assert.throws(() => meter.addAiCostUsd(0.01), /already finished/);
  });

  it('adds compute cost deterministically when cpuRateUsdPerSec is provided', () => {
    let cpuStep = 0;
    let hrStep = 0;
    const meter = Meter.startScanCostMeter({
      scanId: 'scan-clock-1', tier: 'enterprise', cpuRateUsdPerSec: 0.002,
      cpuUsageFn: () => (cpuStep++ === 0 ? { user: 1000, system: 500 } : { user: 2_000_000, system: 500_000 }),
      hrtimeFn: () => (hrStep++ === 0 ? 1_000_000_000n : 1_250_500_000n),
    });
    meter.addBytesRead(1048576);
    meter.addAiCostUsd(0.125);
    assert.deepEqual(meter.finish(), {
      scanId: 'scan-clock-1', tier: 'enterprise', cpuSeconds: 2.5, wallMs: 250.5,
      bytesRead: 1048576, aiCostUsd: 0.125, totalCostUsd: 0.13,
    });
  });
});

describe('GT-S.21: ledger persistence & queryScanCostByTier (positive control 2)', () => {
  beforeEach(() => schemaLedger.at(Ledger.SCAN_COST_SCHEMA_VERSION));
  afterEach(() => schemaLedger.reset());

  it('records scans across free, quick, pro, enterprise and queries exact per-tier breakdowns', async () => {
    const sql = createScanCostFakeSql([{
      id: 1, occurred_at: '2026-12-03T10:00:00Z', account_key: 'em:legacy', surface: 'web', tier: 'pro',
      cpu_seconds: null, wall_ms: null, bytes_read: null, ai_cost_usd: null,
    }]);
    const samples = [
      { scanId: 'f1', tier: 'free', cpuSeconds: 0.2, wallMs: 100, bytesRead: 10_000, aiCostUsd: 0, occurredAt: '2026-12-01T10:00:00Z' },
      { scanId: 'f2', tier: 'free', cpuSeconds: 0.4, wallMs: 200, bytesRead: 30_000, aiCostUsd: 0, occurredAt: '2026-12-02T10:00:00Z' },
      { scanId: 'q1', tier: 'quick', cpuSeconds: 0.8, wallMs: 400, bytesRead: 50_000, aiCostUsd: 0.01, occurredAt: '2026-12-02T11:00:00Z' },
      { scanId: 'p1', tier: 'pro', cpuSeconds: 1.5, wallMs: 800, bytesRead: 200_000, aiCostUsd: 0.15, occurredAt: '2026-12-03T09:00:00Z' },
      { scanId: 'p2', tier: 'pro', cpuSeconds: 2.5, wallMs: 1200, bytesRead: 400_000, aiCostUsd: 0.25, occurredAt: '2026-12-03T12:00:00Z' },
      { scanId: 'e1', tier: 'enterprise', cpuSeconds: 5.0, wallMs: 3000, bytesRead: 2_000_000, aiCostUsd: 1.2, occurredAt: '2026-12-04T08:00:00Z' },
      { scanId: 'old', tier: 'pro', cpuSeconds: 99, wallMs: 99_000, bytesRead: 9_000_000, aiCostUsd: 9.99, occurredAt: '2026-10-15T00:00:00Z' },
    ];
    for (const s of samples) assert.equal(typeof (await Ledger.recordScanCost(sql, s)).id, 'number');

    const report = await Ledger.queryScanCostByTier(sql, { sinceDays: 30, now: NOW });
    assert.deepEqual([report.ok, report.checked, report.status], [true, true, 'checked']);
    assert.deepEqual(report.tiers.map((t) => t.tier), ['enterprise', 'free', 'pro', 'quick']);
    assert.deepEqual(report.byTier.free, { tier: 'free', scanCount: 2, totalCpuSeconds: 0.6, avgCpuSeconds: 0.3, avgWallMs: 150, p95WallMs: 195, maxWallMs: 200, totalBytesRead: 40_000, avgBytesRead: 20_000, totalAiCostUsd: 0, avgAiCostUsd: 0 });
    assert.deepEqual(report.byTier.quick, { tier: 'quick', scanCount: 1, totalCpuSeconds: 0.8, avgCpuSeconds: 0.8, avgWallMs: 400, p95WallMs: 400, maxWallMs: 400, totalBytesRead: 50_000, avgBytesRead: 50_000, totalAiCostUsd: 0.01, avgAiCostUsd: 0.01 });
    assert.deepEqual(report.byTier.pro, { tier: 'pro', scanCount: 2, totalCpuSeconds: 4, avgCpuSeconds: 2, avgWallMs: 1000, p95WallMs: 1180, maxWallMs: 1200, totalBytesRead: 600_000, avgBytesRead: 300_000, totalAiCostUsd: 0.4, avgAiCostUsd: 0.2 });
    assert.deepEqual(report.byTier.enterprise, { tier: 'enterprise', scanCount: 1, totalCpuSeconds: 5, avgCpuSeconds: 5, avgWallMs: 3000, p95WallMs: 3000, maxWallMs: 3000, totalBytesRead: 2_000_000, avgBytesRead: 2_000_000, totalAiCostUsd: 1.2, avgAiCostUsd: 1.2 });

    const proOnly = await Ledger.queryScanCostByTier(sql, { sinceDays: 30, tier: 'PRO', now: NOW });
    assert.deepEqual(proOnly.tiers.map((t) => t.tier), ['pro']);
    assert.equal(proOnly.byTier.pro.scanCount, 2);
  });

  it('pipes meter.finish() directly into recordScanCost and redacts repo URLs', async () => {
    const sql = createScanCostFakeSql();
    const meter = Ledger.startScanCostMeter({ scanId: 'scan-e2e-1', tier: 'quick', repo: 'https://github.com/acme/demo.git?token=secret', surface: 'cli' });
    meter.addBytesRead(2048);
    meter.addAiCostUsd(0.0042);
    await Ledger.recordScanCost(sql, { ...meter.finish(), occurredAt: NOW });
    assert.equal(sql.rows[0].repo, 'acme/demo');
    const out = await Ledger.queryScanCostByTier(sql, { sinceDays: 7, tier: 'quick', now: NOW });
    assert.equal(out.byTier.quick.totalBytesRead, 2048);
    assert.equal(out.byTier.quick.totalAiCostUsd, 0.0042);
  });
});

describe('GT-S.21: three-state honesty & validation (negative controls 1 & 2)', () => {
  afterEach(() => schemaLedger.reset());

  it('returns status not_checked on missing/failing DB or behind/unreadable schema', async () => {
    for (const badSql of [null, undefined, {}]) {
      const out = await Ledger.queryScanCostByTier(badSql, { sinceDays: 30 });
      assert.deepEqual([out.ok, out.checked, out.status], [false, false, 'not_checked']);
      assert.ok(out.reason.length > 0);
    }
    schemaLedger.at(Ledger.SCAN_COST_SCHEMA_VERSION);
    const failed = await Ledger.queryScanCostByTier(() => Promise.reject(new Error('connection refused')));
    assert.deepEqual([failed.ok, failed.checked, failed.status], [false, false, 'not_checked']);
    assert.match(failed.reason, /connection refused/);

    for (const arm of [() => schemaLedger.at(11), () => schemaLedger.unreadable()]) {
      arm();
      const sql = createScanCostFakeSql();
      const out = await Ledger.queryScanCostByTier(sql, { sinceDays: 30 });
      assert.deepEqual([out.ok, out.checked, out.status], [false, false, 'not_checked']);
      assert.deepEqual(sql.queries, []);
      await assert.rejects(() => Ledger.recordScanCost(sql, { scanId: 's1', tier: 'pro', bytesRead: 10, aiCostUsd: 0.01 }), (e) => e && e.code === 'schema_not_checked');
      assert.deepEqual(sql.queries, []);
    }
  });

  it('rejects negative/NaN/non-finite bytes, AI USD, and query params cleanly', async () => {
    schemaLedger.at(Ledger.SCAN_COST_SCHEMA_VERSION);
    const meter = Meter.startScanCostMeter({ scanId: 'scan-val', tier: 'pro' });
    meter.addBytesRead(100);
    meter.addAiCostUsd(0.05);
    for (const bad of [-1, NaN, Infinity, 1.5, '100', null]) assert.throws(() => meter.addBytesRead(bad), RangeError);
    for (const bad of [-0.01, NaN, Infinity, '0.05', null]) assert.throws(() => meter.addAiCostUsd(bad), RangeError);
    assert.deepEqual([meter.finish().bytesRead, meter.finish().aiCostUsd], [100, 0.05]);

    const sql = createScanCostFakeSql();
    for (const bad of [
      { tier: '' }, { tier: 'pro', bytesRead: -1 }, { tier: 'pro', bytesRead: NaN },
      { tier: 'pro', aiCostUsd: -0.01 }, { tier: 'pro', aiCostUsd: NaN },
      { tier: 'pro', cpuSeconds: -1 }, { tier: 'pro', wallMs: Infinity }, { tier: 'pro', surface: 'invalid' },
    ]) await assert.rejects(() => Ledger.recordScanCost(sql, bad), RangeError);
    for (const d of [0, -7, NaN, 999]) await assert.rejects(() => Ledger.queryScanCostByTier(sql, { sinceDays: d }), RangeError);
    assert.deepEqual(sql.queries, []);
  });

  it('aggregates raw rows and enforces additive-only migration with zero library DDL', () => {
    const agg = Meter.aggregateScanCostRows([
      { tier: 'pro', cpu_seconds: 1.5, wall_ms: 500, bytes_read: 100_000, ai_cost_usd: 0.12 },
      { tier: 'pro', cpu_seconds: 2.5, wall_ms: 1500, bytes_read: 300_000, ai_cost_usd: 0.28 },
    ]);
    assert.deepEqual([agg.byTier.pro.avgCpuSeconds, agg.byTier.pro.p95WallMs, agg.byTier.pro.totalAiCostUsd], [2, 1450, 0.4]);

    const mig = fs.readFileSync(path.join(MIGRATIONS_DIR, '0012_usage_events_scan_cost.sql'), 'utf8');
    const alters = mig.split('\n').filter((l) => /^\s*ALTER\s+TABLE/i.test(l));
    assert.equal(alters.length, 4);
    for (const l of alters) assert.doesNotMatch(l, /\bNOT\s+NULL\b/i);
    for (const rel of ['website/app/lib/scan-cost-meter.js', 'website/app/lib/usage-ledger.js']) {
      assert.doesNotMatch(fs.readFileSync(path.join(ROOT, rel), 'utf8'), /CREATE\s+(UNIQUE\s+)?(TABLE|INDEX)|ALTER\s+TABLE/i);
    }
  });
});

describe('GT-S.21: real PostgreSQL round-trip (migration 0012 + queryScanCostByTier)', () => {
  const pg = startLocalPg();
  it('applies migrations 0001..0012 and queries exact per-tier costs on real Postgres', async (t) => {
    if (!pg.available) { t.skip(`NOT CHECKED: ${pg.reason}`); return; }
    try {
      const adapter = fromUrl(pg.url);
      assert.equal((await runMigrations(adapter, MIGRATIONS_DIR)).status, 'applied');
      gate.useAdapterForTests(adapter);
      await Ledger.recordUsage(pg.sql, { accountKey: 'em:legacy-pg', surface: 'web', tier: 'pro', occurredAt: NOW });
      await Ledger.recordScanCost(pg.sql, { scanId: 'pg-f1', tier: 'free', cpuSeconds: 0.25, wallMs: 120, bytesRead: 16384, aiCostUsd: 0, occurredAt: NOW });
      await Ledger.recordScanCost(pg.sql, { scanId: 'pg-p1', tier: 'pro', cpuSeconds: 1.5, wallMs: 500, bytesRead: 100000, aiCostUsd: 0.12, occurredAt: NOW });
      await Ledger.recordScanCost(pg.sql, { scanId: 'pg-p2', tier: 'pro', cpuSeconds: 2.5, wallMs: 1500, bytesRead: 300000, aiCostUsd: 0.28, occurredAt: NOW });
      const out = await Ledger.queryScanCostByTier(pg.sql, { sinceDays: 7, now: NOW });
      assert.deepEqual([out.ok, out.checked, out.tiers.map((x) => x.tier)], [true, true, ['free', 'pro']]);
      assert.deepEqual([out.byTier.pro.scanCount, out.byTier.pro.p95WallMs, out.byTier.pro.totalAiCostUsd], [2, 1450, 0.4]);
    } finally {
      gate.useAdapterForTests(null);
      pg.stop();
    }
  });
});
