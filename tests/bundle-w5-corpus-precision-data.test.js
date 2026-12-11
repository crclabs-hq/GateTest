'use strict';
/**
 * Bundle W5 integration & control-pair tests:
 *   - GT-S.14: corpus-verdicts-gate wired into scripts/corpus-verdicts.js & scripts/real-world-precision.js
 *   - GT-S.15: corpus-growth-verifier wired into scripts/corpus-recall-check.js & scripts/ops/corpus-growth-check.js
 *   - GT-F.323: public-precision-page-data wired into scripts/real-world-precision.js & website/app/precision/page.tsx
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const verdictsLib = require('../scripts/corpus-verdicts');
const realWorld = require('../scripts/real-world-precision');
const { parseArgs: parseRecallArgs, runCorpusRecallCheck } = require('../scripts/corpus-recall-check');
const { parseArgs: parseGrowthArgs, runCorpusGrowthCheck } = require('../scripts/ops/corpus-growth-check');
const { resolvePrecisionStanding } = require('../website/app/lib/public-precision-page-data');
const { calibrate } = require('../src/core/confidence-calibration');
const { BLOCK_THRESHOLD } = require('../src/core/confidence');
const { controlPairCounts } = require('../src/core/control-pairs');

const RW_SCRIPT = path.join(ROOT, 'scripts', 'real-world-precision.js');
const RECALL_SCRIPT = path.join(ROOT, 'scripts', 'corpus-recall-check.js');
const GROWTH_SCRIPT = path.join(ROOT, 'scripts', 'ops', 'corpus-growth-check.js');
const REAL_CORPUS_DIR = path.join(ROOT, 'reliability-corpus');
const REAL_MANIFEST = JSON.parse(fs.readFileSync(path.join(REAL_CORPUS_DIR, 'real-world.json'), 'utf8'));
const REAL_PRECISION_JSON = JSON.parse(fs.readFileSync(path.join(ROOT, 'website', 'app', 'data', 'precision.json'), 'utf8'));
const REAL_STANDING_JSON = JSON.parse(fs.readFileSync(path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json'), 'utf8'));

const sha = (n) => String(n).padStart(40, 'a');
const sha256 = (ch) => ch.repeat(64);
const NOW = '2026-12-06T12:00:00Z';

function makeVerdictFixture(total, judgedCount) {
  const repos = [];
  const repoRecords = {};
  const verdicts = [];
  for (let i = 1; i <= total; i += 1) {
    const name = `repo-${i}`;
    const s = sha(i);
    repos.push({ name, sha: s, maxBlocking: i % 2 });
    if (i <= judgedCount) {
      repoRecords[name] = { sha: s };
      if (i % 2 === 1) {
        verdicts.push({
          repo: name, module: 'security', rule: 'security:eval', file: 'src/app.js', line: 12,
          fingerprint: 'security::security:eval::src/app.js', verdict: 'real',
          reason: 'Confirmed dynamic eval on user-controlled input.', checkedOn: '2026-12-05',
        });
      }
    }
  }
  return { manifest: { repos }, doc: { schemaVersion: 1, repos: repoRecords, verdicts } };
}

function makeGrowthEntries() {
  return [
    { name: 'express', sha: sha(1), addedAt: '2026-11-10T00:00:00Z', category: 'oss' },
    { name: 'fastify', sha: sha(2), addedAt: '2026-12-02T10:00:00Z', category: 'oss' },
    { name: 'ai-bench-next-01', sha: sha(3), addedAt: '2026-12-05T08:00:00Z', category: 'ai-generated' },
    {
      name: 'ossf-mal-archive-01', sha: sha(4), addedAt: '2026-11-20T00:00:00Z', category: 'archived-malware-inert',
      inert: true, neverExecute: true, archiveSha256: sha256('b'), storageMode: 'inert-archive',
      archivePath: 'archives/ossf-mal-archive-01.tar.gz.inert',
    },
  ];
}

function makeMalwareCases(n = 5) {
  return Array.from({ length: n }, (_, i) => ({
    id: `mal-${i + 1}`, expectedLabel: 'install-hook', expectedRule: 'supply-chain:install-script',
  }));
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w5-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('Bundle W5 / GT-S.14 — corpus-verdicts-gate wired into corpus-verdicts & real-world-precision', () => {
  it('auto-enables --require-verdicts at 20/20 judged and keeps it off (NOT CHECKED) at 19/20 (control pair)', () => {
    const full = makeVerdictFixture(20, 20);
    const gateFull = realWorld.resolvePrecisionVerdictMode(full.manifest, full.doc, {});
    assert.equal(gateFull.coverage.status, 'PASSED');
    assert.equal(gateFull.coverage.requireVerdictsDefaultReady, true);
    assert.equal(gateFull.mode.enabled, true);
    assert.equal(gateFull.mode.source, 'auto-default-ready');
    assert.equal(gateFull.mode.status, 'PASSED');

    const partial = makeVerdictFixture(20, 19);
    const gatePartial = realWorld.resolvePrecisionVerdictMode(partial.manifest, partial.doc, {});
    assert.equal(gatePartial.coverage.status, 'BLOCKED');
    assert.equal(gatePartial.coverage.requireVerdictsDefaultReady, false);
    assert.equal(gatePartial.mode.enabled, false);
    assert.equal(gatePartial.mode.status, 'NOT CHECKED');

    const gateForced = realWorld.resolvePrecisionVerdictMode(partial.manifest, partial.doc, { requireVerdicts: true });
    assert.equal(gateForced.mode.enabled, true);
    assert.equal(gateForced.mode.status, 'BLOCKED');

    const gateOverride = realWorld.resolvePrecisionVerdictMode(full.manifest, full.doc, { noRequireVerdicts: true });
    assert.equal(gateOverride.mode.enabled, false);
    assert.equal(gateOverride.mode.source, 'cli-override');
  });

  it('honestly evaluates the real reliability-corpus directory (20/20 judged) with --require-verdicts ON by default', () => {
    const cov = verdictsLib.loadCorpusVerdictCoverage(REAL_CORPUS_DIR);
    assert.equal(cov.totalCount, 20);
    assert.equal(cov.judgedCount, 20);
    assert.equal(cov.status, 'PASSED');
    assert.equal(cov.requireVerdictsDefaultReady, true);

    const defMode = verdictsLib.evaluateCoverageForGate(REAL_MANIFEST, verdictsLib.loadVerdicts(), []);
    assert.equal(defMode.mode.enabled, true);
    assert.equal(defMode.mode.status, 'PASSED');
    assert.equal(defMode.mode.unjudgedRepos.length, 0);
  });

  it('parses --no-require-verdicts and refuses conflicting flags before any clone (CLI exit 2)', () => {
    assert.equal(realWorld.parseArgs(['--no-require-verdicts']).noRequireVerdicts, true);
    const r = spawnSync(process.execPath, [RW_SCRIPT, '--require-verdicts', '--no-require-verdicts'], {
      encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /conflicting flags/);
    assert.doesNotMatch(r.stdout, /--- /, 'no repo clone started');
  });
});

describe('Bundle W5 / GT-S.15 — corpus-growth-verifier wired into corpus-recall-check & ops/corpus-growth-check', () => {
  it('corpus-recall-check enforces planted malware recall floor & archived malware inertness (control pair)', () => {
    const cases = makeMalwareCases(5);
    const fullDetections = cases.map((c) => ({ caseId: c.id, detected: true, rule: c.expectedRule }));
    const passRes = runCorpusRecallCheck({ malwareCases: cases, malwareDetections: fullDetections });
    assert.equal(passRes.ok, true);
    assert.equal(passRes.malwareInertness.ok, true);
    assert.equal(passRes.plantedMalwareFloor.status, 'PASSED');
    assert.equal(passRes.plantedMalwareFloor.recall, 1);

    const lowDetections = cases.slice(0, 3).map((c) => ({ caseId: c.id, detected: true, rule: c.expectedRule }));
    const failRecall = runCorpusRecallCheck({ malwareCases: cases, malwareDetections: lowDetections });
    assert.equal(failRecall.ok, false);
    assert.equal(failRecall.plantedMalwareFloor.status, 'BLOCKED');
    assert.ok(failRecall.combinedEvaluation.failures.some((f) => /planted-malware:/.test(f)));

    const unsafeEntries = [
      ...makeGrowthEntries().slice(0, 2),
      { name: 'bad-mal', sha: sha(9), category: 'archived-malware-inert', inert: false, neverExecute: false, archiveSha256: 'bad', storageMode: 'node_modules' },
    ];
    const failInert = runCorpusRecallCheck({ corpusEntries: unsafeEntries });
    assert.equal(failInert.ok, false);
    assert.equal(failInert.malwareInertness.ok, false);
    assert.ok(failInert.combinedEvaluation.failures.some((f) => /archived-malware-inert:/.test(f)));

    const defaultRun = runCorpusRecallCheck();
    assert.equal(defaultRun.ok, true);
    assert.equal(defaultRun.plantedMalwareFloor.status, 'NOT CHECKED');
    const strictRun = runCorpusRecallCheck({ strictAll: true });
    assert.equal(strictRun.ok, false);
  });

  it('corpus-recall-check CLI parses malware flags and exits 0/1 honestly', () => {
    const parsed = parseRecallArgs(['--malware-cases=a.json', '--malware-detections', 'b.json', '--min-malware-recall=0.95', '--min-malware-cases=5']);
    assert.equal(parsed.malwareCases, 'a.json');
    assert.equal(parsed.malwareDetections, 'b.json');
    assert.equal(parsed.minMalwareRecall, 0.95);
    assert.equal(parsed.minMalwareCases, 5);

    withTempDir((dir) => {
      const cases = makeMalwareCases(5);
      const casesFile = path.join(dir, 'cases.json');
      const detPassFile = path.join(dir, 'det-pass.json');
      const detFailFile = path.join(dir, 'det-fail.json');
      fs.writeFileSync(casesFile, JSON.stringify({ cases }));
      fs.writeFileSync(detPassFile, JSON.stringify({ detections: cases.map((c) => ({ caseId: c.id, detected: true, rule: c.expectedRule })) }));
      fs.writeFileSync(detFailFile, JSON.stringify({ detections: cases.slice(0, 2).map((c) => ({ caseId: c.id, detected: true, rule: c.expectedRule })) }));

      const okRun = spawnSync(process.execPath, [RECALL_SCRIPT, '--malware-cases', casesFile, '--malware-detections', detPassFile, '--json'], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(okRun.status, 0, okRun.stderr);
      assert.equal(JSON.parse(okRun.stdout).plantedMalwareFloor.status, 'PASSED');

      const badRun = spawnSync(process.execPath, [RECALL_SCRIPT, '--malware-cases', casesFile, '--malware-detections', detFailFile, '--json'], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(badRun.status, 1, badRun.stderr);
      assert.equal(JSON.parse(badRun.stdout).plantedMalwareFloor.status, 'BLOCKED');
    });
  });

  it('scripts/ops/corpus-growth-check.js returns PASSED (0), BLOCKED (1), and NOT CHECKED (2) across control pairs & real manifest', () => {
    assert.equal(parseGrowthArgs(['--manifest=x.json', '--strict-malware', '--json']).strictMalware, true);

    withTempDir((dir) => {
      const validManifest = path.join(dir, 'valid.json');
      const unpinnedManifest = path.join(dir, 'unpinned.json');
      const casesFile = path.join(dir, 'cases.json');
      const detFile = path.join(dir, 'det.json');
      const entries = makeGrowthEntries();
      const cases = makeMalwareCases(5);

      fs.writeFileSync(validManifest, JSON.stringify({ repos: entries }));
      fs.writeFileSync(unpinnedManifest, JSON.stringify({ repos: [{ ...entries[0], sha: 'main' }, ...entries.slice(1)] }));
      fs.writeFileSync(casesFile, JSON.stringify(cases));
      fs.writeFileSync(detFile, JSON.stringify(cases.map((c) => ({ caseId: c.id, detected: true, rule: c.expectedRule }))));

      const passed = spawnSync(process.execPath, [
        GROWTH_SCRIPT, '--manifest', validManifest, '--malware-cases', casesFile, '--malware-detections', detFile, '--now', NOW, '--json',
      ], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(passed.status, 0, passed.stdout + passed.stderr);
      assert.equal(JSON.parse(passed.stdout).status, 'PASSED');

      const blocked = spawnSync(process.execPath, [
        GROWTH_SCRIPT, '--manifest', unpinnedManifest, '--now', NOW, '--json',
      ], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr);
      assert.equal(JSON.parse(blocked.stdout).status, 'BLOCKED');

      const missing = spawnSync(process.execPath, [
        GROWTH_SCRIPT, '--manifest', path.join(dir, 'missing.json'), '--now', NOW, '--json',
      ], { encoding: 'utf8', timeout: 30_000 });
      assert.equal(missing.status, 2, missing.stdout + missing.stderr);
      assert.equal(JSON.parse(missing.stdout).status, 'NOT CHECKED');

      const strictUnchecked = runCorpusGrowthCheck({ entries, now: NOW, strictMalware: true });
      assert.equal(strictUnchecked.status, 'NOT CHECKED');
      assert.equal(strictUnchecked.exitCode, 2);
    });

    // Real reliability-corpus/real-world.json: zero unpinned SHAs, honest BLOCKED for missing addedAt/category
    const realRes = runCorpusGrowthCheck({ now: NOW });
    assert.equal(realRes.entryCount, REAL_MANIFEST.repos.length);
    assert.deepEqual(realRes.growth.unpinnedEntries, []);
    assert.equal(realRes.inertness.ok, true);
    assert.equal(realRes.status, 'BLOCKED');
    assert.equal(realRes.exitCode, 1);
  });
});

describe('Bundle W5 / GT-F.323 — public-precision-page-data wired into real-world-precision & website/app/precision/page.tsx', () => {
  it('buildPrecisionOutput attaches audited standing data from real rule-standing.json and blocks dishonest ledgers', () => {
    const baseArgs = {
      measured: [{ name: 'express', url: 'https://github.com/expressjs/express.git', sha: sha(1), blocking: 0, ceiling: 0, ok: true }],
      allFindings: [{ name: 'express', kind: 'precision', findings: [] }],
      manifest: { repos: [{ name: 'express', sha: sha(1), maxBlocking: 0 }] },
      engineVersion: '1.62.0',
      engineCommit: 'abc1234',
      testsDir: path.join(ROOT, 'tests'),
      generatedAt: NOW,
      aggregateRulesByCorpus: realWorld.aggregateRulesByCorpus,
      controlPairCounts,
      calibrate,
      blockThreshold: BLOCK_THRESHOLD,
    };

    const good = realWorld.buildPrecisionOutput({ ...baseArgs, standingLedger: REAL_STANDING_JSON });
    assert.equal(good.honestyAudit.status, 'PASSED');
    assert.equal(good.out.standing.status, 'PASSED');
    assert.equal(good.out.standing.summary.totalRules, REAL_STANDING_JSON.rules.length);
    assert.ok(good.out.standing.summary.totalFp > 0, 'false positives are never hidden');

    const badLedger = {
      rules: [{ ruleId: 'dockerfile:apt-split', standing: 'proven', n: 100, tp: 80, fp: 20, lowerBound: 0.72 }],
    };
    const bad = realWorld.buildPrecisionOutput({ ...baseArgs, standingLedger: badLedger });
    assert.equal(bad.honestyAudit.status, 'BLOCKED');
    assert.ok(bad.honestyAudit.violations.some((v) => v.code === 'BLOCKING_BELOW_LOWER_BOUND'));

    const missing = realWorld.buildPrecisionOutput({ ...baseArgs, standingLedger: null });
    assert.equal(missing.honestyAudit.status, 'NOT CHECKED');
    assert.equal(missing.out.standing.status, 'NOT CHECKED');
  });

  it('website/app/lib/public-precision-page-data verifies real committed precision + rule-standing and withholds dishonest payloads', () => {
    const liveView = resolvePrecisionStanding(REAL_PRECISION_JSON, REAL_STANDING_JSON);
    assert.equal(liveView.verified, true);
    assert.equal(liveView.status, 'PASSED');
    assert.equal(liveView.counts.totalRules, REAL_STANDING_JSON.rules.length);
    assert.equal(liveView.counts.provenBlockingCount, REAL_STANDING_JSON.counts.proven);
    assert.equal(liveView.counts.belowBarNotCheckedCount, REAL_STANDING_JSON.counts.unproven);
    assert.ok(liveView.counts.totalFp > 0);
    assert.match(liveView.methodNote, /95%/);

    const dishonest = resolvePrecisionStanding({
      standing: {
        status: 'PASSED',
        generatedAt: NOW,
        methodNote: liveView.methodNote,
        headline: '0% noise across all repositories',
        summary: { totalRules: 1, provenBlockingCount: 0, advisoryCount: 0, belowBarNotCheckedCount: 1, totalJudged: 0, totalTp: 0, totalFp: 0, overallPrecision: null },
        rules: [{ ruleId: 'x:y', standing: 'NOT CHECKED', judged: 0, tp: 0, fp: 0, precision: null, lowerBound95: null, lastJudgedAt: null }],
      },
    }, null);
    assert.equal(dishonest.verified, false);
    assert.equal(dishonest.status, 'BLOCKED');

    const corrupt = resolvePrecisionStanding({}, null);
    assert.equal(corrupt.verified, false);
    assert.equal(corrupt.status, 'NOT CHECKED');
  });

  it('website/app/precision/page.tsx wires rule-standing.json through public-precision-page-data with zero hardcoded standing numbers', () => {
    const src = fs.readFileSync(path.join(ROOT, 'website', 'app', 'precision', 'page.tsx'), 'utf8');
    assert.match(src, /from "\.\.\/data\/rule-standing\.json"/);
    assert.match(src, /from "\.\.\/lib\/public-precision-page-data"/);
    assert.match(src, /resolvePrecisionStanding\(precision,\s*ruleStanding\)/);
    assert.match(src, /standingView\.methodNote/);
    assert.match(src, /standingView\.counts\.belowBarNotCheckedCount/);
    assert.match(src, /Rule standing ledger: NOT CHECKED/);
    assert.doesNotMatch(src, /0% noise|zero false positives/i);
  });
});
