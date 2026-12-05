'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { makeTempDir, removeTempDir, tempDirEnv } = require('./helpers/tmp-dir');

const REPO_ROOT = path.resolve(__dirname, '..');
const RUNNER_PATH = path.join(REPO_ROOT, 'scripts', 'weekly-flywheel-runner.mjs');
const RUNNER_URL = pathToFileURL(RUNNER_PATH).href;

describe('evaluateRuleStandingTransitions: 95% precision standing ratchet', () => {
  it('promotes advisory rules at >=0.95 precision and >=20 judged, and keeps healthy proven rules', async () => {
    const { evaluateRuleStandingTransitions } = await import(RUNNER_URL);
    const res = evaluateRuleStandingTransitions([
      { ruleId: 'wp-php:wpdb-sqli', currentStanding: 'advisory', judged: 20, precision: 0.95, fpRate: 0.05 },
      { ruleId: 'cfg-taint:sql-query', currentStanding: 'proven', judged: 45, tp: 44, fp: 1 },
      { ruleId: 'python:unsafe-yaml', currentStanding: 'advisory', judged: 30, tp: 29, fp: 1 },
    ]);

    assert.equal(res.verdict, 'PASSED');
    assert.equal(res.readOnly, true);
    assert.equal(res.counts.promoteToProven, 2);
    assert.equal(res.counts.keepProven, 1);
    assert.equal(res.counts.demoteToAdvisory, 0);
    assert.deepEqual(
      res.transitions.map((t) => [t.ruleId, t.action, t.nextStanding]),
      [
        ['cfg-taint:sql-query', 'KEEP_PROVEN', 'proven'],
        ['python:unsafe-yaml', 'PROMOTE_TO_PROVEN', 'proven'],
        ['wp-php:wpdb-sqli', 'PROMOTE_TO_PROVEN', 'proven'],
      ],
    );
  });

  it('mandatorily demotes ANY proven rule whose precision drops below 0.95 or fpRate exceeds 0.05', async () => {
    const { evaluateRuleStandingTransitions } = await import(RUNNER_URL);
    const res = evaluateRuleStandingTransitions([
      { ruleId: 'cfg-taint:open-redirect', currentStanding: 'proven', judged: 40, precision: 0.9499, fpRate: 0.0501 },
      { ruleId: 'wp-php:unauth-ajax', currentStanding: 'proven', judged: 10, tp: 9, fp: 1 },
      { ruleId: 'cfg-taint:sql-query', currentStanding: 'proven', judged: 50, tp: 50, fp: 0 },
    ]);

    assert.equal(res.verdict, 'BLOCKED');
    assert.equal(res.counts.demoteToAdvisory, 2);
    assert.equal(res.mandatoryDemotions.length, 2);
    for (const dem of res.mandatoryDemotions) {
      assert.equal(dem.action, 'DEMOTE_TO_ADVISORY');
      assert.equal(dem.nextStanding, 'advisory');
      assert.equal(dem.verificationState, 'BLOCKED');
      assert.equal(dem.mandatoryDemotion, true);
    }
  });

  it('never promotes rules with <20 judged samples (reports INSUFFICIENT_SAMPLE / NOT CHECKED)', async () => {
    const { evaluateRuleStandingTransitions } = await import(RUNNER_URL);
    const res = evaluateRuleStandingTransitions([
      { ruleId: 'ast-php:nonce-check', currentStanding: 'advisory', judged: 19, precision: 1.0, fpRate: 0 },
      { ruleId: 'ast-php:capability', currentStanding: 'advisory', judged: 0, precision: null, fpRate: null },
    ]);

    assert.equal(res.verdict, 'NOT CHECKED');
    assert.equal(res.counts.insufficientSample, 2);
    assert.equal(res.counts.promoteToProven, 0);
    for (const t of res.transitions) {
      assert.equal(t.action, 'INSUFFICIENT_SAMPLE');
      assert.equal(t.nextStanding, 'advisory');
      assert.equal(t.verificationState, 'NOT CHECKED');
    }
  });

  it('keeps advisory rules at ADVISORY when judged >=20 but precision <0.95', async () => {
    const { evaluateRuleStandingTransitions } = await import(RUNNER_URL);
    const res = evaluateRuleStandingTransitions([
      { ruleId: 'cfg-taint:xss-sink', currentStanding: 'advisory', judged: 25, tp: 22, fp: 3 },
    ]);

    assert.equal(res.verdict, 'ADVISORY');
    assert.equal(res.counts.keepAdvisory, 1);
    assert.equal(res.transitions[0].action, 'KEEP_ADVISORY');
    assert.equal(res.transitions[0].nextStanding, 'advisory');
    assert.equal(res.transitions[0].verificationState, 'ADVISORY');
  });
});

describe('capRefinementClusters: deterministic top-3 cluster capping', () => {
  it('sorts by frequency descending then clusterId ascending and caps strictly to 3 by default', async () => {
    const { capRefinementClusters } = await import(RUNNER_URL);
    const input = [
      { clusterId: 'npm:CWE-79:BLIND_SPOT', frequency: 4 },
      { clusterId: 'wp:CWE-89:BLIND_SPOT', frequency: 9 },
      { clusterId: 'npm:CWE-22:BLIND_SPOT', frequency: 4 },
      { clusterId: 'wp:CWE-862:BLIND_SPOT', frequency: 9 },
      { clusterId: 'py:CWE-78:BLIND_SPOT', frequency: 2 },
    ];
    const snapshot = JSON.stringify(input);
    const capped = capRefinementClusters(input);

    assert.equal(JSON.stringify(input), snapshot, 'input array must not be mutated');
    assert.equal(capped.length, 3);
    assert.deepEqual(
      capped.map((c) => [c.clusterId, c.frequency]),
      [
        ['wp:CWE-862:BLIND_SPOT', 9],
        ['wp:CWE-89:BLIND_SPOT', 9],
        ['npm:CWE-22:BLIND_SPOT', 4],
      ],
    );

    const capped2 = capRefinementClusters([...input].reverse(), 2);
    assert.deepEqual(
      capped2.map((c) => c.clusterId),
      ['wp:CWE-862:BLIND_SPOT', 'wp:CWE-89:BLIND_SPOT'],
    );
  });

  it('handles empty arrays, maxClusters=0, and rejects negative/non-integer caps', async () => {
    const { capRefinementClusters } = await import(RUNNER_URL);
    assert.deepEqual(capRefinementClusters([]), []);
    assert.deepEqual(capRefinementClusters([{ clusterId: 'a', frequency: 5 }], 0), []);
    assert.throws(() => capRefinementClusters([{ clusterId: 'a', frequency: 5 }], -1), RangeError);
    assert.throws(() => capRefinementClusters([{ clusterId: 'a', frequency: 5 }], 1.5), RangeError);
  });
});

describe('runWeeklyFlywheel: four-state honesty, stage orchestration, and symlink-safe atomic writes', () => {
  it('runs all stages via injected runners, caps train clusters at 3, and writes JSON + Markdown atomically', async (t) => {
    const { runWeeklyFlywheel } = await import(RUNNER_URL);
    const dir = makeTempDir('gt-flywheel-all-');
    t.after(() => removeTempDir(dir));

    const outJson = path.join(dir, 'flywheel-report.json');
    const report = runWeeklyFlywheel({
      stage: 'all',
      offline: true,
      out: outJson,
      generatedAt: '2026-11-27T00:00:00.000Z',
      ruleMetrics: [
        { ruleId: 'wp-php:wpdb-sqli', currentStanding: 'advisory', judged: 25, tp: 25, fp: 0 },
        { ruleId: 'cfg-taint:sql-query', currentStanding: 'proven', judged: 40, tp: 39, fp: 1 },
      ],
      runners: {
        harvest: () => ({
          mode: 'offline-replay',
          crashCount: 0,
          p95ParseMs: 2.1,
          totals: { total: 10, TRUE_CATCH: 5, BLIND_SPOT: 5, STALE_FP: 0, REGRESSION_NOISE: 0, SKIPPED_UNAVAILABLE: 0 },
          train: { total: 8, TRUE_CATCH: 4, BLIND_SPOT: 4, STALE_FP: 0, REGRESSION_NOISE: 0, SKIPPED_UNAVAILABLE: 0 },
          holdout: { total: 2, TRUE_CATCH: 1, BLIND_SPOT: 1, STALE_FP: 0, REGRESSION_NOISE: 0, SKIPPED_UNAVAILABLE: 0 },
          records: [
            { cveId: 'CVE-T-1', split: 'train', ecosystem: 'wordpress', cwe: 'CWE-89', classification: 'BLIND_SPOT' },
            { cveId: 'CVE-T-2', split: 'train', ecosystem: 'wordpress', cwe: 'CWE-89', classification: 'BLIND_SPOT' },
            { cveId: 'CVE-T-3', split: 'train', ecosystem: 'npm', cwe: 'CWE-22', classification: 'BLIND_SPOT' },
            { cveId: 'CVE-T-4', split: 'train', ecosystem: 'npm', cwe: 'CWE-79', classification: 'BLIND_SPOT' },
            { cveId: 'CVE-T-5', split: 'train', ecosystem: 'npm', cwe: 'CWE-94', classification: 'BLIND_SPOT' },
            { cveId: 'CVE-H-SECRET', split: 'holdout', ecosystem: 'wordpress', cwe: 'CWE-999', classification: 'BLIND_SPOT' },
          ],
        }),
        refine: ({ selectedClusters }) => {
          assert.equal(selectedClusters.length, 3);
          assert.ok(selectedClusters.every((c) => !c.clusterId.includes('CWE-999')), 'holdout records must never enter refinement clusters');
          return { status: 'PASSED', executed: true, gate: { passed: true, failures: [] }, deltas: { trainTrueCatch: 2 } };
        },
      },
    });

    assert.equal(report.verdict, 'PASSED');
    assert.equal(report.stages.harvest.status, 'PASSED');
    assert.equal(report.stages.refine.status, 'PASSED');
    assert.equal(report.stages.refine.selectedClusters.length, 3);
    assert.equal(report.stages.refine.deferredCount, 1);
    assert.equal(report.stages.grade.status, 'PASSED');

    const jsonText = fs.readFileSync(outJson, 'utf8');
    const mdPath = path.join(dir, 'flywheel-report.md');
    const mdText = fs.readFileSync(mdPath, 'utf8');
    assert.equal(JSON.parse(jsonText).verdict, 'PASSED');
    assert.match(mdText, /# GateTest Weekly Continuous Flywheel Report/);
    assert.match(mdText, /PROMOTE_TO_PROVEN/);
    assert.ok(!jsonText.includes('CVE-H-SECRET'), 'holdout CVE ID must never be emitted in JSON report');
    assert.ok(!mdText.includes('CVE-H-SECRET'), 'holdout CVE ID must never be emitted in Markdown report');
  });

  it('reports NOT CHECKED (never faking PASSED) when a requested stage is skipped or unavailable', async () => {
    const { runWeeklyFlywheel } = await import(RUNNER_URL);
    const report = runWeeklyFlywheel({
      stage: 'all',
      offline: true,
      runners: {
        harvest: () => ({
          mode: 'offline-replay',
          crashCount: 0,
          totals: { total: 4, TRUE_CATCH: 4, BLIND_SPOT: 0, STALE_FP: 0, REGRESSION_NOISE: 0, SKIPPED_UNAVAILABLE: 0 },
        }),
        refine: () => ({ status: 'NOT CHECKED', executed: false, reason: 'Baseline scorecard missing' }),
      },
      // No ruleMetrics supplied -> grade is also NOT CHECKED
    });

    assert.equal(report.stages.harvest.status, 'PASSED');
    assert.equal(report.stages.refine.status, 'NOT CHECKED');
    assert.equal(report.stages.grade.status, 'NOT CHECKED');
    assert.equal(report.verdict, 'NOT CHECKED');
  });

  it('marks unrequested stages NOT CHECKED while returning PASSED when the requested single stage passes', async () => {
    const { runWeeklyFlywheel } = await import(RUNNER_URL);
    const report = runWeeklyFlywheel({
      stage: 'grade',
      offline: true,
      ruleMetrics: [{ ruleId: 'wp-php:wpdb-sqli', currentStanding: 'proven', judged: 30, tp: 30, fp: 0 }],
    });

    assert.equal(report.stages.harvest.status, 'NOT CHECKED');
    assert.equal(report.stages.refine.status, 'NOT CHECKED');
    assert.equal(report.stages.grade.status, 'PASSED');
    assert.equal(report.verdict, 'PASSED');
  });

  it('refuses to write JSON or Markdown report through a symlink (O_NOFOLLOW)', async (t) => {
    const { runWeeklyFlywheel, writeFileAtomicSafe } = await import(RUNNER_URL);
    const dir = makeTempDir('gt-flywheel-symlink-');
    t.after(() => removeTempDir(dir));

    const victim = path.join(dir, 'victim.txt');
    fs.writeFileSync(victim, 'DO-NOT-OVERWRITE', 'utf8');

    const jsonLink = path.join(dir, 'report.json');
    fs.symlinkSync(victim, jsonLink);
    assert.throws(
      () => writeFileAtomicSafe(jsonLink, '{"bad":true}\n'),
      (err) => err && (err.code === 'ELOOP' || /symlink/i.test(err.message)),
    );
    assert.equal(fs.readFileSync(victim, 'utf8'), 'DO-NOT-OVERWRITE');

    const danglingLink = path.join(dir, 'dangling.json');
    fs.symlinkSync(path.join(dir, 'nonexistent.json'), danglingLink);
    assert.throws(
      () => runWeeklyFlywheel({
        stage: 'grade',
        offline: true,
        out: danglingLink,
        ruleMetrics: [{ ruleId: 'wp-php:wpdb-sqli', currentStanding: 'proven', judged: 30, tp: 30, fp: 0 }],
      }),
      (err) => err && (err.code === 'ELOOP' || /symlink/i.test(err.message)),
    );
  });

  it('delegates default harvest runner with --offline-replay (zero egress) via execFileSync', async () => {
    const { runWeeklyFlywheel } = await import(RUNNER_URL);
    let capturedArgs = null;
    const report = runWeeklyFlywheel({
      stage: 'harvest',
      offline: true,
      execFile: (_bin, args) => {
        capturedArgs = args;
        const outIdx = args.indexOf('--out');
        assert.ok(outIdx > 0, 'must pass --out');
        fs.writeFileSync(args[outIdx + 1], JSON.stringify({
          mode: 'offline-replay',
          crashCount: 0,
          p95ParseMs: 1.2,
          totals: { total: 2, TRUE_CATCH: 2, BLIND_SPOT: 0, STALE_FP: 0, REGRESSION_NOISE: 0, SKIPPED_UNAVAILABLE: 0 },
          records: [],
        }), 'utf8');
        return '';
      },
    });

    assert.ok(Array.isArray(capturedArgs));
    assert.ok(capturedArgs.includes('--offline-replay'), 'offline mode must invoke harvester with --offline-replay');
    assert.equal(report.verdict, 'PASSED');
    assert.equal(report.stages.harvest.totals.TRUE_CATCH, 2);
  });

  it('CLI exits 0 on PASSED grade and exits 1 on BLOCKED mandatory demotion while writing JSON + Markdown', (t) => {
    const dir = makeTempDir('gt-flywheel-cli-');
    t.after(() => removeTempDir(dir));

    const passMetrics = path.join(dir, 'pass-metrics.json');
    const failMetrics = path.join(dir, 'fail-metrics.json');
    const outPath = path.join(dir, 'out.json');
    const mdPath = path.join(dir, 'out.md');

    fs.writeFileSync(passMetrics, JSON.stringify([
      { ruleId: 'wp-php:wpdb-sqli', currentStanding: 'advisory', judged: 24, tp: 24, fp: 0 },
    ]), 'utf8');
    fs.writeFileSync(failMetrics, JSON.stringify([
      { ruleId: 'wp-php:wpdb-sqli', currentStanding: 'proven', judged: 25, tp: 20, fp: 5 },
    ]), 'utf8');

    const childEnv = { ...process.env, ...tempDirEnv(dir) };
    const okRun = spawnSync(
      process.execPath,
      [RUNNER_PATH, '--stage=grade', '--offline', `--metrics=${passMetrics}`, `--out=${outPath}`],
      { encoding: 'utf8', env: childEnv },
    );
    assert.equal(okRun.status, 0, okRun.stderr);
    assert.match(okRun.stdout, /verdict=PASSED/);
    assert.equal(JSON.parse(fs.readFileSync(outPath, 'utf8')).verdict, 'PASSED');
    assert.match(fs.readFileSync(mdPath, 'utf8'), /PROMOTE_TO_PROVEN/);

    const badRun = spawnSync(
      process.execPath,
      [RUNNER_PATH, '--stage=grade', '--offline', `--metrics=${failMetrics}`, `--out=${outPath}`],
      { encoding: 'utf8', env: childEnv },
    );
    assert.equal(badRun.status, 1);
    assert.match(badRun.stdout, /verdict=BLOCKED/);
    assert.equal(JSON.parse(fs.readFileSync(outPath, 'utf8')).verdict, 'BLOCKED');
    assert.match(fs.readFileSync(mdPath, 'utf8'), /DEMOTE_TO_ADVISORY/);
  });
});
