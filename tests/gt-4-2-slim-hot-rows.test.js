'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const {
  compressScanResultSummary,
  decompressScanResultSummary,
  measurePer1000ScansGrowth,
  rollupDailyUsageRows,
  sweepExpiredTempEntries,
  rotateTelemetryJsonl,
} = require('../src/core/hot-row-slim');

function makeVerboseScanResult(index) {
  const bigLog = `trace-line-${index}: `.repeat(180);
  const bigDiff = `@@ -1,40 +1,40 @@\n-const x = req.body.id;\n+const x = Number(req.body.id);\n`.repeat(30);
  const findings = Array.from({ length: 12 }, (_, i) => ({
    ruleId: i < 3 ? `GT-SEC-00${i + 1}` : `GT-WARN-0${i}`,
    severity: i < 3 ? 'blocking' : 'warning',
    file: `src/routes/handler-${i}.js`,
    line: 20 + i,
    snippet: `function handler${i}(req, res) { return db.query("SELECT * FROM t WHERE id=" + req.query.id); }`.repeat(4),
    diff: bigDiff,
    evidence: { rawAst: { tokens: Array.from({ length: 40 }, (__, k) => `tok_${k}`) }, stdout: bigLog },
  }));
  return {
    verdict: 'BLOCKED',
    grade: 'C',
    score: 68,
    commitSha: `abc1234567890def${String(index).padStart(4, '0')}`,
    findings,
    modules: [
      { id: 'security', status: 'blocked', stdout: bigLog, stderr: bigLog },
      { id: 'lint', status: 'passed', stdout: bigLog },
      { id: 'supply-chain', status: 'passed', stdout: bigLog },
      { id: 'browser-e2e', status: 'not_checked', reason: 'no_browser', stdout: bigLog },
    ],
    rawFiles: { 'src/app.js': 'const a = 1;\n'.repeat(400), 'src/db.js': 'module.exports = {};\n'.repeat(300) },
    diffs: [bigDiff, bigDiff],
    logs: [bigLog, bigLog, bigLog],
  };
}

test('Control 1: aged result_json compression preserves key fields and cuts per-1000-scan growth >= 70%', (t) => {
  const samples = [makeVerboseScanResult(1), makeVerboseScanResult(2), makeVerboseScanResult(3)];
  const slim = compressScanResultSummary(samples[0]);

  assert.equal(slim.slimVersion, 1);
  assert.equal(slim.verdict, 'BLOCKED');
  assert.equal(slim.grade, 'C');
  assert.equal(slim.score, 68);
  assert.equal(slim.blockingCount, 3);
  assert.equal(slim.warningCount, 9);
  assert.equal(slim.notCheckedCount, 1);
  assert.deepEqual(slim.moduleCounts, { total: 4, passed: 2, blocked: 1, notChecked: 1 });
  assert.equal(slim.commitSha, 'abc1234567890def0001');
  assert.deepEqual(slim.topFindingIds.slice(0, 3), ['GT-SEC-001', 'GT-SEC-002', 'GT-SEC-003']);
  assert.equal('rawFiles' in slim, false);
  assert.equal('diffs' in slim, false);
  assert.equal('logs' in slim, false);

  const gzipped = compressScanResultSummary(samples[0], { gzip: true });
  assert.equal(gzipped.encoding, 'gzip+base64');
  assert.deepEqual(decompressScanResultSummary(gzipped), slim);

  const growth = measurePer1000ScansGrowth(samples);
  assert.equal(growth.status, 'ok');
  assert.equal(growth.sampleCount, 3);
  assert.ok(growth.reductionPct >= 70, `expected >= 70% reduction, got ${growth.reductionPct}%`);
  assert.equal(growth.savedBytesPer1000, growth.rawBytesPer1000 - growth.slimBytesPer1000);
  t.diagnostic(`GT-4.2 per-1000-scans growth: rawBytesPer1000=${growth.rawBytesPer1000} slimBytesPer1000=${growth.slimBytesPer1000} savedBytesPer1000=${growth.savedBytesPer1000} reductionPct=${growth.reductionPct}%`);

  assert.equal(compressScanResultSummary('{not-json').status, 'not_checked');
  assert.equal(decompressScanResultSummary({ encoding: 'gzip+base64', payload: '!!!' }).status, 'not_checked');
  assert.equal(measurePer1000ScansGrowth([]).status, 'not_checked');
});

test('Control 2: daily rollup aggregates usage_events and api_calls across days and tiers without loss', () => {
  const rows = [
    { occurred_at: '2026-11-01T01:15:00Z', surface: 'cli', tier: 'pro', tokens_in: 1200, tokens_out: 300, usd_estimated: 0.015, duration_ms: 420, bytes_read: 8192 },
    { occurred_at: '2026-11-01T23:55:00Z', surface: 'cli', tier: 'pro', tokens_in: 800, tokens_out: 200, usd_estimated: 0.01, duration_ms: 580, bytes_read: 4096 },
    { created_at: '2026-11-01T12:00:00Z', tier: 'free', tokens: 500, costUsd: 0.0025, duration_ms: 300, bytesRead: 1024 },
    { occurred_at: '2026-11-02T00:05:00Z', surface: 'webhook', tier: 'pro', tokens_in: 2000, tokens_out: 500, usd_estimated: 0.025, wallMs: 900, bytesRead: 16384 },
    { occurred_at: '2026-11-02T14:30:00Z', surface: 'webhook', tier: 'free', tokens: 1000, cost_usd: 0.005, wall_ms: 250, bytes_read: 2048 },
    { occurred_at: 'not-a-date', surface: 'cli', tier: 'pro', tokens: 999 },
  ];
  const res = rollupDailyUsageRows(rows);
  assert.equal(res.status, 'ok');
  assert.equal(res.skippedRows, 1);
  assert.deepEqual(res.buckets, [
    { utcDay: '2026-11-01', surface: 'api', tier: 'free', eventCount: 1, totalTokens: 500, totalCostUsd: 0.0025, totalWallMs: 300, totalBytesRead: 1024 },
    { utcDay: '2026-11-01', surface: 'cli', tier: 'pro', eventCount: 2, totalTokens: 2500, totalCostUsd: 0.025, totalWallMs: 1000, totalBytesRead: 12288 },
    { utcDay: '2026-11-02', surface: 'webhook', tier: 'free', eventCount: 1, totalTokens: 1000, totalCostUsd: 0.005, totalWallMs: 250, totalBytesRead: 2048 },
    { utcDay: '2026-11-02', surface: 'webhook', tier: 'pro', eventCount: 1, totalTokens: 2500, totalCostUsd: 0.025, totalWallMs: 900, totalBytesRead: 16384 },
  ]);
  const totalEvents = res.buckets.reduce((s, b) => s + b.eventCount, 0);
  const totalTokens = res.buckets.reduce((s, b) => s + b.totalTokens, 0);
  assert.equal(totalEvents, 5);
  assert.equal(totalTokens, 6500);
  assert.equal(rollupDailyUsageRows(null).status, 'not_checked');
});

test('Control 3: /tmp sweeper removes only old gt- entries and protects fresh, foreign, and symlink-escape paths', (t) => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'gt42-sweep-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'gt42-outside-'));
  t.after(() => {
    fs.rmSync(sandbox, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  const now = Date.parse('2026-12-01T00:00:00Z');
  const maxAgeMs = 24 * 60 * 60 * 1000;
  const oldTime = new Date(now - 3 * maxAgeMs);
  const freshTime = new Date(now - 60 * 1000);

  const oldGt = path.join(sandbox, 'gt-mutate-old');
  const freshGt = path.join(sandbox, 'gt-mutate-new');
  const foreignOld = path.join(sandbox, 'other-app-old');
  const outsideTarget = path.join(outside, 'precious.txt');
  const escapeLink = path.join(sandbox, 'gt-escape-link');

  fs.mkdirSync(oldGt);
  fs.writeFileSync(path.join(oldGt, 'payload.txt'), 'x'.repeat(2048));
  fs.mkdirSync(freshGt);
  fs.writeFileSync(path.join(freshGt, 'fresh.txt'), 'keep');
  fs.mkdirSync(foreignOld);
  fs.writeFileSync(path.join(foreignOld, 'foreign.txt'), 'do-not-delete');
  fs.writeFileSync(outsideTarget, 'outside-secret');
  fs.symlinkSync(outside, escapeLink);

  fs.utimesSync(oldGt, oldTime, oldTime);
  fs.utimesSync(freshGt, freshTime, freshTime);
  fs.utimesSync(foreignOld, oldTime, oldTime);
  fs.lutimesSync(escapeLink, oldTime, oldTime);

  const dry = sweepExpiredTempEntries({ tmpDir: sandbox, maxAgeMs, now, dryRun: true });
  assert.equal(dry.status, 'ok');
  assert.deepEqual(dry.removed, ['gt-mutate-old']);
  assert.equal(fs.existsSync(oldGt), true);

  const res = sweepExpiredTempEntries({ tmpDir: sandbox, maxAgeMs, now });
  assert.equal(res.status, 'ok');
  assert.deepEqual(res.removed, ['gt-mutate-old']);
  assert.deepEqual(res.kept, ['gt-mutate-new']);
  assert.equal(res.skippedForeign, 2);
  assert.ok(res.bytesFreed >= 2048);
  assert.equal(fs.existsSync(oldGt), false);
  assert.equal(fs.existsSync(freshGt), true);
  assert.equal(fs.existsSync(foreignOld), true);
  assert.equal(fs.existsSync(outsideTarget), true);

  assert.equal(sweepExpiredTempEntries({ tmpDir: path.join(sandbox, 'missing'), maxAgeMs, now }).status, 'not_checked');
});

test('Control 4: telemetry JSONL rotator leaves small files alone, rotates oversized files, caps backups, and fails honestly', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt42-rot-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const filePath = path.join(dir, 'telemetry.jsonl');
  const smallBody = '{"event":"scan","ms":12}\n';
  fs.writeFileSync(filePath, smallBody);

  const quiet = rotateTelemetryJsonl({ filePath, maxBytes: 1024, maxBackups: 2 });
  assert.equal(quiet.status, 'ok');
  assert.equal(quiet.rotated, false);
  assert.equal(quiet.originalBytes, Buffer.byteLength(smallBody));
  assert.equal(fs.readFileSync(filePath, 'utf8'), smallBody);

  for (let round = 1; round <= 3; round += 1) {
    const payload = `{"round":${round},"msg":"${'a'.repeat(80)}"}\n`.repeat(20);
    fs.writeFileSync(filePath, payload);
    const rot = rotateTelemetryJsonl({ filePath, maxBytes: 256, maxBackups: 2 });
    assert.equal(rot.status, 'ok');
    assert.equal(rot.rotated, true);
    assert.equal(rot.originalBytes, Buffer.byteLength(payload));
    assert.ok(rot.compressedBytes > 0 && rot.compressedBytes < rot.originalBytes);
    assert.equal(rot.archivePath, `${filePath}.1.gz`);
    assert.equal(fs.statSync(filePath).size, 0);
    const restored = zlib.gunzipSync(fs.readFileSync(rot.archivePath)).toString('utf8');
    assert.equal(restored, payload);
  }

  assert.equal(fs.existsSync(`${filePath}.1.gz`), true);
  assert.equal(fs.existsSync(`${filePath}.2.gz`), true);
  assert.equal(fs.existsSync(`${filePath}.3.gz`), false);

  const missing = rotateTelemetryJsonl({ filePath: path.join(dir, 'missing.jsonl'), maxBytes: 256 });
  assert.equal(missing.status, 'not_checked');
  assert.equal(missing.rotated, false);
  assert.ok(missing.reason);
});
