'use strict';

/**
 * Integration & control-pair tests for Bundle W4 wiring:
 *   - GT-S.13: standing-ratchet-guard -> generate-rule-standing & sync-rule-standing
 *   - GT-F.320: weekly-holdout-job -> holdout-list & holdout-scan
 *   - GT-F.321: judging-adjudication -> judge-findings & lib/judge/verdicts
 *   - GT-F.316: answer-key-stage2 -> answer-key-precision
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const { evaluateLedgerTransition, main: genMain } = require('../scripts/generate-rule-standing');
const { syncRuleStanding } = require('../scripts/sync-rule-standing');
const { validateList, validateHoldoutManifest, readList, LIST_PATH } = require('../scripts/lib/holdout-list');
const { buildHoldoutSample, extractBlockingFindings, main: holdoutMain } = require('../scripts/holdout-scan');
const { buildOutputs } = require('../scripts/lib/judge/verdicts');
const { run: runJudge, evaluateJudgementBatch } = require('../scripts/judge-findings');
const {
  scoreOne, scoreStage2Pairs, verifyRepoLabCacheHygiene, main: answerKeyMain,
} = require('../scripts/answer-key-precision');
const { clopperPearsonLowerBound } = require('../src/core/answer-key-stage2');

const REAL_LEDGER_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const REAL_LEDGER = JSON.parse(fs.readFileSync(REAL_LEDGER_PATH, 'utf8'));
const clone = (v) => JSON.parse(JSON.stringify(v));
const hex40 = (ch, idx = 0) => `${String(idx).padStart(4, '0')}${String(ch).repeat(36)}`.slice(0, 40);

function withTmpDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('Bundle W4 / GT-S.13: standing ratchet guard wired into generate & sync scripts', () => {
  it('control pair: unchanged real ledger passes; planted threshold loosening and synthetic promotion block', () => {
    const ok = evaluateLedgerTransition(REAL_LEDGER, REAL_LEDGER);
    assert.equal(ok.diff.status, 'PASSED');
    assert.equal(ok.ratchet.status, 'PASSED');
    assert.equal(ok.ratchet.requiresPr, false);
    assert.match(ok.prSummary, /No standing transitions detected/);

    const loosened = clone(REAL_LEDGER);
    loosened.thresholds.provenBound = 0.9;
    const badThresh = evaluateLedgerTransition(REAL_LEDGER, loosened);
    assert.equal(badThresh.ratchet.status, 'BLOCKED');
    assert.ok(badThresh.ratchet.violations.some((v) => v.code === 'threshold_loosened'));
    assert.match(badThresh.prSummary, /threshold_loosened/);

    const synthPromoted = clone(REAL_LEDGER);
    const target = synthPromoted.rules.find((r) => r.standing === 'unproven');
    target.standing = 'proven';
    target.n = 90; target.tp = 90; target.fp = 0; target.lowerBound = 0.96;
    target.controlPair = true; target.controlPairs = 1; target.syntheticOnly = true;
    const badSynth = evaluateLedgerTransition(REAL_LEDGER, synthPromoted);
    assert.equal(badSynth.ratchet.status, 'BLOCKED');
    assert.ok(badSynth.ratchet.violations.some((v) => v.code === 'synthetic_promotion'));
  });

  it('generate-rule-standing CLI --check --ratchet passes on live repo and blocks against stricter base', () => {
    assert.equal(genMain(['--check', '--ratchet']), 0);
    withTmpDir('gt-w4-s13-', (tmp) => {
      const stricterBase = clone(REAL_LEDGER);
      stricterBase.thresholds.provenBound = 0.99;
      const baseFile = path.join(tmp, 'base.json');
      const summaryOut = path.join(tmp, 'summary.md');
      fs.writeFileSync(baseFile, JSON.stringify(stricterBase));
      const exitCode = genMain(['--check', '--ratchet-base', baseFile, '--pr-summary-out', summaryOut]);
      assert.equal(exitCode, 1);
      assert.match(fs.readFileSync(summaryOut, 'utf8'), /threshold_loosened/);
    });
  });

  it('syncRuleStanding --check preserves existing behavior and blocks ratchet loosening against stricter base', () => {
    const ok = syncRuleStanding({ check: true });
    assert.equal(ok.ok, true);
    assert.equal(ok.ratchet.status, 'PASSED');
    assert.match(ok.prSummary, /Nightly Rule Standing Update/);

    const stricterBase = clone(REAL_LEDGER);
    stricterBase.thresholds.minJudged = 999;
    const blocked = syncRuleStanding({ check: true, ratchetBase: stricterBase });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.ratchet.status, 'BLOCKED');
    assert.ok(blocked.ratchet.violations.some((v) => v.code === 'threshold_loosened'));
  });
});

describe('Bundle W4 / GT-F.320: weekly holdout manifest & sampling wired into holdout-list & holdout-scan', () => {
  it('control pair: clean unseen list passes; tuning repo from real-world.json is refused', () => {
    const clean = {
      week: '2026-W51',
      seed: 'adr034-2026-W51',
      retired: [],
      repos: [
        { id: 'acme_alpha', url: 'https://github.com/acme/alpha', sha: hex40('1', 1), language: 'js-ts', why: 'unseen control 1' },
        { id: 'acme_beta', url: 'https://github.com/acme/beta', sha: hex40('2', 2), language: 'python', why: 'unseen control 2' },
        { id: 'acme_gamma', url: 'https://github.com/acme/gamma', sha: hex40('3', 3), language: 'go', why: 'unseen control 3' },
        { id: 'acme_delta', url: 'https://github.com/acme/delta', sha: hex40('4', 4), language: 'java', why: 'unseen control 4' },
        { id: 'acme_epsilon', url: 'https://github.com/acme/epsilon', sha: hex40('5', 5), language: 'terraform', why: 'unseen control 5' },
      ],
    };
    assert.deepEqual(validateList(clean, { strict: true }), []);
    assert.equal(validateHoldoutManifest(clean).status, 'PASSED');

    const contaminated = clone(clean);
    contaminated.repos[0] = {
      id: 'OWASP_NodeGoat', url: 'https://github.com/OWASP/NodeGoat',
      sha: hex40('9', 9), language: 'js-ts', why: 'planted tuning repo',
    };
    const errors = validateList(contaminated);
    assert.ok(errors.some((e) => e.includes('TUNING_CONTAMINATION')), `expected TUNING_CONTAMINATION, got: ${errors.join('; ')}`);

    withTmpDir('gt-w4-f320-', (tmp) => {
      const badFile = path.join(tmp, 'bad-list.json');
      fs.writeFileSync(badFile, JSON.stringify(contaminated));
      assert.throws(() => readList(badFile), /TUNING_CONTAMINATION/);
      assert.throws(() => holdoutMain(['--list', badFile, '--dry-run']), /TUNING_CONTAMINATION/);
    });
  });

  it('buildHoldoutSample deterministically samples across 12 repos and marks unparsed/unscanned NOT CHECKED', () => {
    withTmpDir('gt-w4-f320-scan-', (tmp) => {
      const rows = [];
      for (let i = 1; i <= 12; i += 1) {
        const id = `org_repo${i}`;
        const sha = hex40('a', i);
        const repoDir = path.join(tmp, id);
        fs.mkdirSync(repoDir, { recursive: true });
        const checks = [];
        for (let k = 1; k <= 8; k += 1) {
          checks.push({ name: `sec:sqli:src/f${k}.js:${k}`, file: `src/f${k}.js`, line: k, passed: false, severity: 'error', blocking: true });
        }
        fs.writeFileSync(path.join(repoDir, 'scan-report.json'), JSON.stringify({ unparsedFiles: 0, results: [{ module: 'security', checks }] }));
        rows.push({ id, url: `https://github.com/org/repo${i}`, sha, status: 'scanned', scan: { status: 'scanned', report: 'scan-report.json' } });
      }
      const list = { week: '2026-W51', seed: 'seed-w51' };
      const sampleA = buildHoldoutSample({ list, rows, outDir: tmp, maxPerRule: 5, maxTotal: 50 });
      const sampleB = buildHoldoutSample({ list, rows: [...rows].reverse(), outDir: tmp, maxPerRule: 5, maxTotal: 50 });
      assert.equal(sampleA.status, 'PASSED');
      assert.equal(sampleA.completeCoverage, true);
      assert.equal(sampleA.unparsedFiles, 0);
      assert.equal(sampleA.sampled.length, 5);
      assert.deepEqual(sampleA.sampled, sampleB.sampled);

      const withUnscanned = buildHoldoutSample({
        list, rows: [...rows, { id: 'org_missing', sha: hex40('f', 99), status: 'not checked' }],
        outDir: tmp, maxPerRule: 5, maxTotal: 50,
      });
      assert.equal(withUnscanned.status, 'NOT CHECKED');
      assert.equal(withUnscanned.completeCoverage, false);
      assert.equal(withUnscanned.unparsedFiles, 1);

      const extracted = extractBlockingFindings({ unparsedFiles: 2, results: [{ checks: [{ name: 'a:b', file: 'a.js', passed: false, severity: 'warning' }] }] }, rows[0]);
      assert.equal(extracted.unparsedFiles, 2);
      assert.equal(extracted.findings.length, 0);
    });
    assert.equal(readList(LIST_PATH).repos.length, 30);
  });
});

describe('Bundle W4 / GT-F.321: dual-judge adjudication & rollup wired into judge-findings & verdicts', () => {
  const modelsDistinct = { 'ai-a': 'model-alpha', 'ai-b': 'model-beta' };
  const cal = {
    schemaVersion: 1, promptVersion: 'judge-v1', models: modelsDistinct, threshold: 0.95, minAgreed: 20,
    families: { inj: { agreed: 80, agreedCorrect: 80, agreedAccuracy: 1 } },
  };
  const mkRow = (id, aLabel, bLabel, extra = {}) => ({
    id, packet: { ruleId: 'inj:eval', file: 'src/a.js', line: 2 },
    a: aLabel === null ? null : { valid: true, label: aLabel, evidence: 'eval(x)', reason: 'r' },
    b: bLabel === null ? null : { valid: true, label: bLabel, evidence: 'eval(x)', reason: 'r' },
    ...extra,
  });

  it('control pair: rejects single judge and non-independent judges/adjudicators; resolves independent adjudication', () => {
    const missingB = buildOutputs({ rows: [mkRow('r1', 'TP', null)], models: modelsDistinct, calibration: cal, kappa: null, repoLabel: 'demo', judgedOn: '2026-12-06' });
    assert.equal(missingB.counts.emitted, 0);
    assert.equal(missingB.notChecked[0].reason, 'MISSING_SECOND_JUDGE');
    assert.equal(missingB.standingRollup.status, 'NOT CHECKED');

    const sameModelStrict = buildOutputs({
      rows: [mkRow('r2', 'TP', 'TP')],
      models: { 'ai-a': 'same-model', 'ai-b': 'same-model' },
      calibration: { ...cal, models: { 'ai-a': 'same-model', 'ai-b': 'same-model' } },
      kappa: null, repoLabel: 'demo', judgedOn: '2026-12-06', strictIndependence: true,
    });
    assert.equal(sameModelStrict.counts.emitted, 0);
    assert.equal(sameModelStrict.blocked.length, 1);
    assert.equal(sameModelStrict.blocked[0].reasonCode, 'NON_INDEPENDENT_JUDGES');

    const badAdj = buildOutputs({
      rows: [mkRow('r3', 'TP', 'FP')],
      models: modelsDistinct, calibration: cal, kappa: 0, repoLabel: 'demo', judgedOn: '2026-12-06',
      adjudications: { r3: { judgeId: 'ai-a', model: 'model-gamma', verdict: 'tp' } },
    });
    assert.equal(badAdj.counts.emitted, 0);
    assert.equal(badAdj.blocked.length, 1);
    assert.equal(badAdj.blocked[0].reasonCode, 'NON_INDEPENDENT_ADJUDICATOR');

    const goodAdj = buildOutputs({
      rows: [mkRow('r4', 'TP', 'FP')],
      models: modelsDistinct, calibration: cal, kappa: 0, repoLabel: 'demo', judgedOn: '2026-12-06',
      adjudications: { r4: { judgeId: 'judge-gamma', model: 'model-gamma', verdict: 'tp' } },
    });
    assert.equal(goodAdj.counts.adjudicated, 1);
    assert.equal(goodAdj.counts.emitted, 1);
    assert.equal(goodAdj.doc.verdicts[0].source, 'ai-adjudicated');
    assert.equal(goodAdj.doc.verdicts[0].adjudicator, 'judge-gamma');
    assert.equal(goodAdj.standingRollup.rules['inj:eval'].adjudicated, 1);
  });

  it('judge-findings CLI supports --adjudications, --rollup-out, and --strict-independence end-to-end', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w4-f321-'));
    try {
      const repo = path.join(tmp, 'repo');
      fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
      fs.writeFileSync(path.join(repo, 'src', 'a.js'), 'function f(req) {\n  return eval(req.q);\n}\n');
      const report = path.join(tmp, 'rep.json');
      fs.writeFileSync(report, JSON.stringify([{ ruleId: 'inj:eval', file: 'src/a.js', line: 2, message: 'eval' }]));
      const calFile = path.join(tmp, 'cal.json');
      const sameModels = { 'ai-a': 'claude-sonnet-5', 'ai-b': 'claude-sonnet-5' };
      fs.writeFileSync(calFile, JSON.stringify({
        schemaVersion: 1, promptVersion: 'judge-v1', models: sameModels, threshold: 0.95, minAgreed: 20,
        families: { inj: { agreed: 80, agreedCorrect: 80, agreedAccuracy: 1 } },
      }));
      const rollupOut = path.join(tmp, 'rollup.json');
      const judge = async () => ({ text: JSON.stringify({ label: 'TP', evidence: 'return eval(req.q);', reason: 'real eval' }), usage: { input: 100, output: 20 } });

      const blockedRun = await runJudge([
        '--report', report, '--root', repo, '--calibration', calFile,
        '--model', 'claude-sonnet-5', '--model-b', 'claude-sonnet-5',
        '--strict-independence', '--rollup-out', rollupOut,
        '--out-dir', path.join(tmp, 'out1'), '--date', '2026-12-06',
      ], { env: {}, judge, log: () => {} });
      assert.equal(blockedRun.exitCode, 3);
      assert.equal(blockedRun.summary.blocked, 1);
      assert.equal(JSON.parse(fs.readFileSync(rollupOut, 'utf8')).status, 'BLOCKED');

      const batch = evaluateJudgementBatch([
        {
          findingId: 'b1', ruleId: 'inj:eval',
          judgeA: { judgeId: 'a', model: 'm1', provider: 'p1', verdict: 'unsure' },
          judgeB: { judgeId: 'b', model: 'm2', provider: 'p2', verdict: 'unsure' },
        },
      ]);
      assert.equal(batch.outcomes[0].countsAgainstPrecision, true);
      assert.equal(batch.rollup.rules['inj:eval'].unsure, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Bundle W4 / GT-F.316: answer-key stage 2 wired into answer-key-precision', () => {
  function makeStage2Pair(id, rule, idx, extra = {}) {
    return {
      id, rule, preFixSha: hex40('a', idx), fixSha: hex40('b', idx),
      files: [`src/f-${idx}.js`], changedFiles: 1, hunks: 2, changedLines: 14,
      controls: {
        positive: { file: `src/f-${idx}.js`, changedRanges: [{ start: 10, end: 20 }] },
        quiet: { file: `src/f-${idx}.js` },
      },
      ...extra,
    };
  }

  it('control pair: live repo passes lab-cache hygiene; tracked lab-cache path blocks', () => {
    const live = verifyRepoLabCacheHygiene(ROOT);
    assert.equal(live.clean, true);
    assert.equal(live.status, 'PASSED');
    assert.equal(answerKeyMain(['--check-hygiene'], { repoRoot: ROOT }), 0);

    const dirty = verifyRepoLabCacheHygiene(ROOT, ['src/index.js', '.lab-cache/realvuln/item.json']);
    assert.equal(dirty.clean, false);
    assert.equal(dirty.status, 'BLOCKED');
    assert.equal(answerKeyMain(['--check-hygiene'], { repoFiles: ['src/index.js', '.lab-cache/raw.json'] }), 1);
  });

  it('scores CleanVul stage-2 pairs with exact Clopper-Pearson lower bound and rejects noisy/refactor commits', () => {
    const pairs = [];
    const findingsByKey = {};
    for (let i = 1; i <= 60; i += 1) {
      const id = `GHSA-OK-${i}`;
      pairs.push(makeStage2Pair(id, 'sqli:raw', i));
      findingsByKey[id] = { preFix: [{ file: `src/f-${i}.js`, line: 15, rule: 'sqli:raw' }], postFix: [] };
    }
    const cleanRes = scoreStage2Pairs({ pairs, findingsByKey });
    assert.equal(cleanRes.status, 'PASSED');
    assert.equal(cleanRes.pairsScored, 60);
    assert.equal(cleanRes.cleanVul.accepted, 60);
    assert.equal(cleanRes.cleanVul.rejected, 0);
    assert.equal(cleanRes.totals.clopperPearsonLower95, Math.round(clopperPearsonLowerBound(60, 60) * 10000) / 10000);
    assert.ok(cleanRes.totals.clopperPearsonLower95 >= 0.95);

    const dsRes = scoreOne({ id: 's2-test', title: 'Stage 2', kind: 'stage2-pairs', pairs, findingsByKey }, {});
    assert.equal(dsRes.status, 'scored');
    assert.equal(dsRes.stage2Status, 'PASSED');
    assert.equal(dsRes.pairsScored, 60);

    const dirtyPairs = [
      ...pairs.slice(0, 2),
      makeStage2Pair('GHSA-BUMP', 'sqli:raw', 91, { files: ['package-lock.json'], changedFiles: 1 }),
      makeStage2Pair('GHSA-REFACTOR', 'sqli:raw', 92, { changedFiles: 6, hunks: 9, changedLines: 250 }),
    ];
    const dirtyRes = scoreStage2Pairs({ pairs: dirtyPairs, findingsByKey });
    assert.equal(dirtyRes.status, 'NOT CHECKED');
    assert.equal(dirtyRes.cleanVul.rejected, 2);
    assert.equal(dirtyRes.uncheckedKeys.length, 2);

    withTmpDir('gt-w4-f316-', (tmp) => {
      const payloadFile = path.join(tmp, 'pairs.json');
      fs.writeFileSync(payloadFile, JSON.stringify({ pairs, findingsByKey }));
      const code = answerKeyMain(['--stage2-pairs', payloadFile, '--out-dir', tmp, '--date', '2026-12-06'], { repoFiles: ['src/index.js'] });
      assert.equal(code, 0);
      const written = JSON.parse(fs.readFileSync(path.join(tmp, 'stage2-results-2026-12-06.json'), 'utf8'));
      assert.equal(written.status, 'PASSED');
      assert.equal(written.pairsScored, 60);

      assert.throws(
        () => answerKeyMain(['--stage2-pairs', payloadFile, '--out-dir', tmp, '--date', '2026-12-06'], { repoFiles: ['benchmarks/raw/leak.json'] }),
        /lab-cache hygiene BLOCKED/,
      );
    });
  });
});
