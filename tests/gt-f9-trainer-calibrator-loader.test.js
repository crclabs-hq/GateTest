'use strict';

const { describe, it } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');

const {
  DEFAULT_MAX_AGE_DAYS, DEFAULT_MIN_SAMPLES,
  computeCalibratedWeight, sanitizeDismissalStats, loadDismissalsStore,
  loadCalibrationStore, applyCalibratedConfidence, evaluateTrainerNightlyHonesty,
} = require('../src/core/trainer-calibrator-loader');
const CC = require('../website/app/lib/trainers/confidence-calibrator.js');

const NOW = '2026-12-04T12:00:00.000Z';
const FRESH_TS = '2026-12-02T12:00:00.000Z';
const STALE_TS = '2026-11-01T12:00:00.000Z';

function writeJson(dir, name, obj) {
  const filePath = path.join(dir, name);
  fs.writeFileSync(filePath, JSON.stringify(obj), 'utf8');
  return filePath;
}

describe('GT-F.9 loadCalibrationStore — positive controls', () => {
  it('loads a fresh canonical store with slope/intercept and buckets', () => {
    const dir = makeTempDir('gt-f9-');
    const storePath = writeJson(dir, 'canonical.json', {
      trainedAt: FRESH_TS, sampleCount: 60, threshold: 0.72,
      rules: {
        'taint:sql-injection': { slope: 0.85, intercept: 0.05, threshold: 0.7, sampleCount: 35 },
        'secrets:generic': {
          buckets: [{ min: 0.0, max: 0.5, calibrated: 0.25 }, { min: 0.5, max: 1.0, calibrated: 0.88 }],
          sampleCount: 25,
        },
      },
    });
    const res = loadCalibrationStore(storePath, { now: NOW });
    assert.strictEqual(res.status, 'PASSED');
    assert.deepStrictEqual([res.loaded, res.stale, res.ruleCount, res.sampleCount, res.ageDays], [true, false, 2, 60, 2]);
    assert.strictEqual(res.calibration.threshold, 0.72);
  });

  it('loads real confidence-calibrator-latest.json recommendations and legacy aliases', () => {
    const dir = makeTempDir('gt-f9-legacy-');
    const trainerPath = writeJson(dir, 'confidence-calibrator-latest.json', {
      generatedAt: FRESH_TS, notChecked: [],
      recommendations: [
        { rule: 'secrets:generic', kind: 'downgrade-severity', fpRatio: 0.6, totalDismissals: 14 },
        { rule: 'noise:comment', kind: 'add-suppression-marker', suppressibleRatio: 0.8, totalDismissals: 12 },
      ],
    });
    const r1 = loadCalibrationStore(trainerPath, { now: NOW });
    assert.strictEqual(r1.status, 'PASSED');
    assert.strictEqual(r1.ruleCount, 2);
    assert.strictEqual(r1.sampleCount, 26);
    assert.strictEqual(r1.calibration.rules['secrets:generic'].weight, 0.4);

    const legacyPath = writeJson(dir, 'legacy.json', {
      updatedAt: FRESH_TS, totalSamples: 30, blockThreshold: 0.75,
      ruleCalibrations: [{ ruleId: 'ssrf:fetch', buckets: [{ min: 0, max: 1, value: 0.9 }], samples: 30 }],
    });
    const r2 = loadCalibrationStore(legacyPath, { now: NOW });
    assert.strictEqual(r2.status, 'PASSED');
    assert.strictEqual(r2.calibration.rules['ssrf:fetch'].buckets[0].calibrated, 0.9);
  });
});

describe('GT-F.9 loadCalibrationStore — NOT CHECKED honesty controls', () => {
  it('returns NOT CHECKED on missing, directory, empty, or corrupt JSON stores', () => {
    const dir = makeTempDir('gt-f9-bad-');
    const missing = loadCalibrationStore(path.join(dir, 'nope.json'), { now: NOW });
    assert.strictEqual(missing.status, 'NOT CHECKED');
    assert.strictEqual(missing.loaded, false);
    assert.strictEqual(missing.calibration, null);
    assert.strictEqual(loadCalibrationStore(dir, { now: NOW }).status, 'NOT CHECKED');

    const emptyPath = path.join(dir, 'empty.json');
    fs.writeFileSync(emptyPath, '', 'utf8');
    assert.strictEqual(loadCalibrationStore(emptyPath, { now: NOW }).status, 'NOT CHECKED');

    const corruptPath = path.join(dir, 'corrupt.json');
    fs.writeFileSync(corruptPath, '{not-json', 'utf8');
    const corrupt = loadCalibrationStore(corruptPath, { now: NOW });
    assert.strictEqual(corrupt.status, 'NOT CHECKED');
    assert.match(corrupt.reason, /corrupt JSON/);
  });

  it('returns NOT CHECKED with stale=true and ageDays when older than maxAgeDays', () => {
    const dir = makeTempDir('gt-f9-stale-');
    const stalePath = writeJson(dir, 'stale.json', {
      trainedAt: STALE_TS, sampleCount: 50, rules: { 'xss:innerhtml': { weight: 0.8 } },
    });
    const res = loadCalibrationStore(stalePath, { now: NOW });
    assert.deepStrictEqual([res.status, res.loaded, res.stale, res.calibration], ['NOT CHECKED', false, true, null]);
    assert.ok(res.ageDays > DEFAULT_MAX_AGE_DAYS);
  });

  it('returns NOT CHECKED on upstream notChecked, empty/low samples, or out-of-range weights', () => {
    const dir = makeTempDir('gt-f9-invalid-');
    const up = writeJson(dir, 'up.json', {
      generatedAt: FRESH_TS,
      notChecked: [{ input: 'finding_dismissals', reason: 'DATABASE_URL is not set' }],
      recommendations: [],
    });
    const rUp = loadCalibrationStore(up, { now: NOW });
    assert.strictEqual(rUp.status, 'NOT CHECKED');
    assert.match(rUp.reason, /DATABASE_URL is not set/);

    const under = writeJson(dir, 'under.json', { trainedAt: FRESH_TS, sampleCount: DEFAULT_MIN_SAMPLES - 1, rules: { 'r:1': { weight: 0.9 } } });
    assert.strictEqual(loadCalibrationStore(under, { now: NOW }).status, 'NOT CHECKED');

    const zero = writeJson(dir, 'zero.json', { trainedAt: FRESH_TS, sampleCount: 0, rules: { 'r:1': { weight: 0.9 } } });
    assert.strictEqual(loadCalibrationStore(zero, { now: NOW }).status, 'NOT CHECKED');

    for (const [idx, bad] of [
      { 'r:w': { weight: 1.5 } }, { 'r:neg': { weight: -0.1 } },
      { 'r:th': { weight: 0.8, threshold: 1.2 } }, { 'r:sl': { slope: 1.4, intercept: 0 } },
      { 'r:bk': { buckets: [{ min: 0.8, max: 0.2, calibrated: 0.5 }] } },
    ].entries()) {
      const p = writeJson(dir, `bad-${idx}.json`, { trainedAt: FRESH_TS, sampleCount: 40, rules: bad });
      const out = loadCalibrationStore(p, { now: NOW });
      assert.deepStrictEqual([out.status, out.loaded, out.calibration], ['NOT CHECKED', false, null]);
    }
  });
});

describe('GT-F.9 applyCalibratedConfidence — control pairs', () => {
  it('never mutates confidence when store is missing, NOT CHECKED, or rule is absent', () => {
    const failed = { status: 'NOT CHECKED', loaded: false, reason: 'stale', calibration: null };
    assert.deepStrictEqual(applyCalibratedConfidence(0.82, 'taint:sql', failed), { score: 0.82, calibrated: false, status: 'NOT CHECKED', reason: 'stale' });
    const r2 = applyCalibratedConfidence(0.82, 'taint:sql', null);
    assert.strictEqual(r2.score, 0.82);
    assert.strictEqual(r2.calibrated, false);
    assert.strictEqual(r2.status, 'NOT CHECKED');
  });

  it('computes bounded calibrated confidence from slope/intercept, buckets, and weights', () => {
    const dir = makeTempDir('gt-f9-apply-');
    const storePath = writeJson(dir, 'store.json', {
      trainedAt: FRESH_TS, sampleCount: 80,
      rules: {
        'r:linear': { slope: 0.9, intercept: 0.2 },
        'r:drop': { slope: 0.5, intercept: -0.4 },
        'r:buckets': { buckets: [{ min: 0.0, max: 0.5, calibrated: 0.2 }, { min: 0.5, max: 1.0, calibrated: 0.92 }] },
        'r:weight': { weight: 0.5 },
      },
    });
    const loaded = loadCalibrationStore(storePath, { now: NOW });
    assert.strictEqual(loaded.status, 'PASSED');
    assert.deepStrictEqual(applyCalibratedConfidence(0.95, 'r:linear', loaded), { score: 1, calibrated: true, status: 'PASSED', ruleId: 'r:linear' });
    assert.deepStrictEqual(applyCalibratedConfidence(0.5, 'r:drop', loaded), { score: 0, calibrated: true, status: 'PASSED', ruleId: 'r:drop' });
    assert.deepStrictEqual(applyCalibratedConfidence(0.5, 'r:buckets', loaded), { score: 0.92, calibrated: true, status: 'PASSED', ruleId: 'r:buckets' });
    assert.deepStrictEqual(applyCalibratedConfidence(0.8, 'r:weight', loaded), { score: 0.4, calibrated: true, status: 'PASSED', ruleId: 'r:weight' });

    const unknown = applyCalibratedConfidence(0.75, 'r:unknown', loaded);
    assert.strictEqual(unknown.status, 'NOT CHECKED');
    assert.strictEqual(unknown.calibrated, false);
    assert.strictEqual(unknown.score, 0.75);
  });
});

describe('GT-F.9 evaluateTrainerNightlyHonesty — control pairs', () => {
  it('returns PASSED only when storeWritten=true, samples>0, validRules>0, and zero errors', () => {
    const ok = evaluateTrainerNightlyHonesty({ storeWritten: true, sampleCount: 45, validRules: 3, errors: [] });
    assert.strictEqual(ok.status, 'PASSED');
    assert.strictEqual(ok.passed, true);
    assert.deepStrictEqual(ok.reasons, []);
  });

  it('refuses PASSED on zero samples, unwritten store, upstream notChecked, or errors', () => {
    const zeroSamples = evaluateTrainerNightlyHonesty({ storeWritten: true, sampleCount: 0, validRules: 0, errors: [] });
    assert.strictEqual(zeroSamples.status, 'NOT CHECKED');
    assert.strictEqual(zeroSamples.passed, false);

    const unwritten = evaluateTrainerNightlyHonesty({ storeWritten: false, sampleCount: 45, validRules: 3, errors: [] });
    assert.strictEqual(unwritten.status, 'BLOCKED');
    assert.strictEqual(unwritten.passed, false);

    const errored = evaluateTrainerNightlyHonesty({ storeWritten: true, sampleCount: 45, validRules: 3, errors: ['db timeout'] });
    assert.strictEqual(errored.status, 'BLOCKED');
    assert.strictEqual(errored.passed, false);

    const noDb = evaluateTrainerNightlyHonesty({
      storeWritten: false, sampleCount: 0, validRules: 0, errors: [],
      notChecked: [{ input: 'finding_dismissals', reason: 'DATABASE_URL is not set' }],
    });
    assert.strictEqual(noDb.status, 'NOT CHECKED');
    assert.strictEqual(noDb.passed, false);
    assert.ok(noDb.reasons.some((r) => /DATABASE_URL/.test(r)));
  });
});

describe('GT-F.9 wired confidence-calibrator — end-to-end control pairs', () => {
  it('(a) missing, placeholder, invalid/unreachable PG, or invalid local store produces NOT CHECKED with exact single reason', async () => {
    const unset = await CC.calibrate({ env: {} });
    assert.strictEqual(unset.status, 'NOT CHECKED');
    assert.strictEqual(unset.notChecked.length, 1);
    assert.match(unset.notChecked[0].reason, /DATABASE_URL is not set/);

    const placeholder = await CC.calibrate({ env: { DATABASE_URL: '${{ secrets.DATABASE_URL }}' } });
    assert.strictEqual(placeholder.status, 'NOT CHECKED');
    assert.strictEqual(placeholder.notChecked.length, 1);
    assert.match(placeholder.notChecked[0].reason, /DATABASE_URL is not set/);

    const invalidScheme = await CC.calibrate({ env: { DATABASE_URL: 'http://localhost:5432/gt' } });
    assert.strictEqual(invalidScheme.status, 'NOT CHECKED');
    assert.strictEqual(invalidScheme.notChecked.length, 1);
    assert.match(invalidScheme.notChecked[0].reason, /must be a postgres:\/\/ URL/);

    const unreachablePg = await CC.calibrate({ env: { DATABASE_URL: 'postgres://u:secret-pw@127.0.0.1:1/gt' } });
    assert.strictEqual(unreachablePg.status, 'NOT CHECKED');
    assert.strictEqual(unreachablePg.notChecked.length, 1);
    assert.match(unreachablePg.notChecked[0].reason, /reading finding_dismissals failed.*ECONNREFUSED/);
    assert.doesNotMatch(unreachablePg.notChecked[0].reason, /secret-pw/);

    const dir = makeTempDir('gt-f9-wired-bad-');
    const missingStore = await CC.calibrate({ storePath: path.join(dir, 'absent.json'), now: NOW });
    assert.strictEqual(missingStore.status, 'NOT CHECKED');
    assert.strictEqual(missingStore.notChecked.length, 1);
    assert.strictEqual(missingStore.notChecked[0].input, 'calibration_store');
    assert.match(missingStore.notChecked[0].reason, /not found/);

    const corruptPath = path.join(dir, 'corrupt.json');
    fs.writeFileSync(corruptPath, '{bad-json', 'utf8');
    const corruptStore = await CC.calibrate({ storePath: corruptPath, now: NOW });
    assert.strictEqual(corruptStore.status, 'NOT CHECKED');
    assert.strictEqual(corruptStore.notChecked.length, 1);
    assert.match(corruptStore.notChecked[0].reason, /corrupt JSON/);

    // Persisting an unset-DB report and reloading it must never silently pass.
    const latestPath = writeJson(dir, 'confidence-calibrator-latest.json', unset);
    const reloaded = loadCalibrationStore(latestPath, { now: new Date().toISOString() });
    assert.strictEqual(reloaded.status, 'NOT CHECKED');
    assert.match(reloaded.reason, /DATABASE_URL is not set/);
  });

  it('(b) valid dismissals records calibrate weights honestly and round-trip through loadCalibrationStore', async () => {
    const dir = makeTempDir('gt-f9-wired-ok-');
    const report = await CC.calibrate({
      statsByRule: async () => [
        {
          rule: 'secrets:generic',
          totalDismissals: 15,
          uniqueScans: 10,
          uniqueIps: 5,
          reasonBreakdown: { 'false-positive': 12, other: 3 },
          firstSeenAt: new Date('2026-11-01T00:00:00Z'),
          lastSeenAt: new Date('2026-12-01T00:00:00Z'),
        },
        {
          rule: 'noise:comment',
          totalDismissals: 10,
          uniqueScans: 8,
          uniqueIps: 6,
          reasonBreakdown: { intended: 6, 'wont-fix': 2, other: 2 },
          firstSeenAt: '2026-11-10T00:00:00Z',
          lastSeenAt: '2026-12-02T00:00:00Z',
        },
      ],
    });
    assert.strictEqual(report.status, 'PASSED');
    assert.deepStrictEqual(report.notChecked, []);
    assert.strictEqual(report.rulesAnalysed, 2);
    assert.strictEqual(report.sampleCount, 25);
    assert.strictEqual(report.recommendations.length, 2);
    assert.strictEqual(report.recommendations[0].weight, 0.2);
    assert.strictEqual(report.recommendations[1].weight, 0.2);

    const latestPath = writeJson(dir, 'confidence-calibrator-latest.json', report);
    const loaded = CC.loadCalibrationStore(latestPath, { now: new Date().toISOString() });
    assert.strictEqual(loaded.status, 'PASSED');
    assert.strictEqual(loaded.ruleCount, 2);
    assert.strictEqual(loaded.sampleCount, 25);

    const applied = CC.applyCalibratedConfidence(0.9, 'secrets:generic', loaded);
    assert.deepStrictEqual(applied, { score: 0.18, calibrated: true, status: 'PASSED', ruleId: 'secrets:generic' });

    const honesty = CC.evaluateTrainerNightlyHonesty({
      storeWritten: true,
      sampleCount: report.sampleCount,
      validRules: report.recommendations.length,
      errors: [],
      notChecked: report.notChecked,
    });
    assert.strictEqual(honesty.status, 'PASSED');
    assert.strictEqual(honesty.passed, true);

    // Loading that persisted valid store via calibrate({ storePath }) also passes cleanly.
    const viaStore = await CC.calibrate({ storePath: latestPath, now: new Date().toISOString() });
    assert.strictEqual(viaStore.status, 'PASSED');
    assert.deepStrictEqual(viaStore.notChecked, []);
    assert.strictEqual(viaStore.rulesAnalysed, 2);
    assert.strictEqual(viaStore.calibration.rules['secrets:generic'].weight, 0.2);
  });

  it('(c) fixture-polluted and corrupt entries are excluded and surfaced as NOT CHECKED without crashing', async () => {
    const report = await CC.calibrate({
      statsByRule: async () => [
        null,
        { rule: '__proto__', totalDismissals: 10, uniqueIps: 5, reasonBreakdown: { 'false-positive': 10 } },
        { rule: 'security:bad-date', totalDismissals: 10, uniqueIps: 5, reasonBreakdown: { 'false-positive': 8 }, firstSeenAt: new Date('invalid') },
        { rule: 'security:neg', totalDismissals: -3, uniqueIps: 5, reasonBreakdown: { 'false-positive': 8 } },
        { rule: 'security:bad-breakdown', totalDismissals: 10, uniqueIps: 5, reasonBreakdown: { 'false-positive': Number.NaN } },
        { rule: 'totally-novel-rule', totalDismissals: 50, uniqueScans: 20, uniqueIps: 15, reasonBreakdown: { 'false-positive': 45, other: 5 } },
        { rule: 'rule-A', totalDismissals: 30, uniqueScans: 10, uniqueIps: 8, reasonBreakdown: { 'false-positive': 25, other: 5 } },
        {
          rule: 'security:real-rule',
          totalDismissals: 12,
          uniqueScans: 6,
          uniqueIps: 4,
          reasonBreakdown: { 'false-positive': 9, other: 3 },
          firstSeenAt: new Date('2026-11-01T00:00:00Z'),
          lastSeenAt: new Date('2026-12-01T00:00:00Z'),
        },
      ],
    });
    assert.strictEqual(report.status, 'NOT CHECKED');
    assert.strictEqual(report.rulesAnalysed, 1);
    assert.strictEqual(report.recommendations.length, 1);
    assert.strictEqual(report.recommendations[0].rule, 'security:real-rule');
    assert.strictEqual(report.fixtureRecordsExcluded.count, 2);
    assert.strictEqual(report.corruptRecordsExcluded, 5);
    assert.ok(report.notChecked.some((n) => /fixture-polluted/.test(n.reason) && /totally-novel-rule/.test(n.reason)));
    assert.ok(report.notChecked.some((n) => /5 corrupt record/.test(n.reason)));
    const md = CC.renderMarkdown(report);
    assert.match(md, /## NOT CHECKED/);

    // Direct store loader also refuses a JSON store polluted with known test-fixture rule keys.
    const dir = makeTempDir('gt-f9-fixture-store-');
    const pollutedPath = writeJson(dir, 'polluted.json', {
      trainedAt: FRESH_TS, sampleCount: 50,
      rules: { 'totally-novel-rule': { weight: 0.4, sampleCount: 50 } },
    });
    const loaded = loadCalibrationStore(pollutedPath, { now: NOW });
    assert.strictEqual(loaded.status, 'NOT CHECKED');
    assert.match(loaded.reason, /fixture-polluted/);
  });

  it('(d) rejects out-of-range numeric timestamps without throwing while accepting valid epoch ms', () => {
    const validMs = Date.parse('2026-11-15T00:00:00.000Z');
    const res = sanitizeDismissalStats([
      { rule: 'sec:huge-pos', totalDismissals: 10, uniqueIps: 5, reasonBreakdown: { 'false-positive': 8 }, firstSeenAt: 1e20 },
      { rule: 'sec:huge-neg', totalDismissals: 10, uniqueIps: 5, reasonBreakdown: { 'false-positive': 8 }, lastSeenAt: -1e20 },
      { rule: 'sec:max-safe', totalDismissals: 10, uniqueIps: 5, reasonBreakdown: { 'false-positive': 8 }, firstSeenAt: Number.MAX_SAFE_INTEGER },
      { rule: 'sec:valid-ms', totalDismissals: 10, uniqueIps: 5, reasonBreakdown: { 'false-positive': 8 }, firstSeenAt: validMs, lastSeenAt: validMs + 1000 },
    ]);
    assert.strictEqual(res.corruptRecordsExcluded, 3);
    assert.strictEqual(res.stats.length, 1);
    assert.strictEqual(res.stats[0].rule, 'sec:valid-ms');
    assert.strictEqual(res.stats[0].firstSeenAt, '2026-11-15T00:00:00.000Z');
    assert.strictEqual(res.stats[0].lastSeenAt, '2026-11-15T00:00:01.000Z');
    assert.ok(res.notChecked.some((n) => /3 corrupt record/.test(n.reason)));

    const dir = makeTempDir('gt-f9-ts-');
    const badTsStore = writeJson(dir, 'huge-ts.json', {
      trainedAt: 1e20, sampleCount: 40, rules: { 'sec:ok': { weight: 0.5 } },
    });
    const loaded = loadCalibrationStore(badTsStore, { now: NOW });
    assert.strictEqual(loaded.status, 'NOT CHECKED');
  });

  it('(e) keeps reviewer-attention weight monotonically non-increasing across tiers when suppressibleRatio dominates', () => {
    const at9Ips = CC._classifyRule({
      rule: 'noise:suppress-all',
      uniqueIps: 9,
      totalDismissals: 20,
      reasonBreakdown: { intended: 20 },
    });
    const at10Ips = CC._classifyRule({
      rule: 'noise:suppress-all',
      uniqueIps: 10,
      totalDismissals: 20,
      reasonBreakdown: { intended: 20 },
    });
    assert.strictEqual(at9Ips.kind, 'add-suppression-marker');
    assert.strictEqual(at9Ips.weight, 0);
    assert.strictEqual(at10Ips.kind, 'reviewer-attention');
    assert.strictEqual(at10Ips.fpRatio, 0);
    assert.strictEqual(at10Ips.suppressibleRatio, 1);
    assert.strictEqual(at10Ips.weight, 0);
    assert.ok(at10Ips.weight <= at9Ips.weight);

    // Control pair: fpRatio=0 and suppressibleRatio=0 stays weight=1.
    const otherOnly = CC._classifyRule({
      rule: 'noise:other-only',
      uniqueIps: 12,
      totalDismissals: 25,
      reasonBreakdown: { other: 25 },
    });
    assert.strictEqual(otherOnly.kind, 'reviewer-attention');
    assert.strictEqual(otherOnly.fpRatio, 0);
    assert.strictEqual(otherOnly.suppressibleRatio, 0);
    assert.strictEqual(otherOnly.weight, 1);
    assert.strictEqual(computeCalibratedWeight({ fpRatio: 0, suppressibleRatio: 1 }), 0);
    assert.strictEqual(computeCalibratedWeight({ fpRatio: 0, suppressibleRatio: 0 }), 1);
  });

  it('(f) redacts credentials and flattens multiline errors in reader and statsByRule catch blocks and warnOnce', async () => {
    const secretErr = 'connect failed postgresql://alice:s3cr3t@db.example/prod\nstack line 2\r\nstack line 3';
    const warnings = [];

    const fromStats = await loadDismissalsStore({
      statsByRule: async () => { throw new Error(secretErr); },
      warnOnce: (m) => warnings.push(m),
    });
    assert.strictEqual(fromStats.status, 'NOT CHECKED');
    assert.strictEqual(fromStats.notChecked.length, 1);
    const statsReason = fromStats.notChecked[0].reason;
    assert.ok(statsReason.includes('postgresql://***@db.example/prod'));
    assert.ok(!statsReason.includes('alice:s3cr3t'));
    assert.ok(!statsReason.includes('stack line 2'));
    assert.ok(!/[\r\n]/.test(statsReason));
    assert.strictEqual(warnings.length, 1);
    assert.ok(warnings[0].includes('postgresql://***@db.example/prod'));
    assert.ok(!warnings[0].includes('alice:s3cr3t'));
    assert.ok(!/[\r\n]/.test(warnings[0]));

    const fromReader = await loadDismissalsStore({
      env: { DATABASE_URL: 'postgresql://alice:s3cr3t@ep-x.neon.tech/prod' },
      _makeReader: () => { throw new Error(secretErr); },
    });
    assert.strictEqual(fromReader.status, 'NOT CHECKED');
    const readerReason = fromReader.notChecked[0].reason;
    assert.ok(readerReason.includes('postgresql://***@db.example/prod'));
    assert.ok(!readerReason.includes('alice:s3cr3t'));
    assert.ok(!/[\r\n]/.test(readerReason));

    // Negative control: clean error without credentials keeps message intact on one line.
    const cleanErr = await loadDismissalsStore({
      statsByRule: async () => { throw new Error('query timeout after 5s'); },
    });
    assert.match(cleanErr.notChecked[0].reason, /query timeout after 5s/);
  });

  it('(g) trims rule identifiers before forbidden/fixture checks and guards non-array sanitizeDismissalStats input', () => {
    for (const nonArr of [null, undefined, {}, 'not-array', 42]) {
      const res = sanitizeDismissalStats(nonArr);
      assert.deepStrictEqual(res.stats, []);
      assert.strictEqual(res.corruptRecordsExcluded, 1);
      assert.strictEqual(res.notChecked.length, 1);
      assert.match(res.notChecked[0].reason, /non_array_input/);
    }

    const padded = sanitizeDismissalStats([
      { rule: ' __proto__ ', totalDismissals: 10, uniqueIps: 5, reasonBreakdown: { 'false-positive': 8 } },
      { rule: ' rule-A ', totalDismissals: 10, uniqueIps: 5, reasonBreakdown: { 'false-positive': 8 } },
      { rule: ' security:trimmed ', totalDismissals: 10, uniqueIps: 5, reasonBreakdown: { 'false-positive': 8 } },
    ]);
    assert.strictEqual(padded.corruptRecordsExcluded, 1);
    assert.strictEqual(padded.fixtureRecordsExcluded.count, 1);
    assert.strictEqual(padded.fixtureRecordsExcluded.keys['rule-A'], 1);
    assert.strictEqual(padded.stats.length, 1);
    assert.strictEqual(padded.stats[0].rule, 'security:trimmed');

    // Same trimming guard in loadCalibrationStore / normalizeRuleEntry.
    const dir = makeTempDir('gt-f9-trim-');
    const protoStore = writeJson(dir, 'proto.json', {
      trainedAt: FRESH_TS, sampleCount: 30, rules: { ' __proto__ ': { weight: 0.5 } },
    });
    assert.strictEqual(loadCalibrationStore(protoStore, { now: NOW }).status, 'NOT CHECKED');

    const fixtureStore = writeJson(dir, 'fixture.json', {
      trainedAt: FRESH_TS, sampleCount: 30, rules: { ' rule-A ': { weight: 0.5 } },
    });
    const fixRes = loadCalibrationStore(fixtureStore, { now: NOW });
    assert.strictEqual(fixRes.status, 'NOT CHECKED');
    assert.match(fixRes.reason, /fixture-polluted/);

    const validPaddedStore = writeJson(dir, 'trimmed-ok.json', {
      trainedAt: FRESH_TS, sampleCount: 30, rules: { ' security:trimmed ': { weight: 0.5 } },
    });
    const okRes = loadCalibrationStore(validPaddedStore, { now: NOW });
    assert.strictEqual(okRes.status, 'PASSED');
    assert.strictEqual(okRes.calibration.rules['security:trimmed'].weight, 0.5);
  });
});
