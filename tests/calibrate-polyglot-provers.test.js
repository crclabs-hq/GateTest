'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const REPO_ROOT = path.resolve(__dirname, '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'calibrate-polyglot-provers.mjs');
const EXPECTED_HONESTY = 'Synthetic control-pair calibration is strictly separated from human-judged field verdicts in website/app/data/rule-standing.json.';

async function loadHarness() {
  return import(pathToFileURL(SCRIPT_PATH).href);
}

describe('calibrate-polyglot-provers — 10-prover 1,600-trial Sovereign calibration suite', () => {
  it('calibrates all 10 Sovereign provers at 80 trials each (1,600 trials) in <5s with >=0.95 Wilson LB and 0 FP', async () => {
    const { runPolyglotCalibration, PROVER_SPECS } = await loadHarness();
    assert.equal(PROVER_SPECS.length, 10);

    const t0 = Date.now();
    const report = runPolyglotCalibration({ trials: 80 });
    const elapsedMs = Date.now() - t0;

    assert.equal(report.schemaVersion, 1);
    assert.equal(report.verdict, 'PASSED');
    assert.equal(report.ok, true);
    assert.equal(report.honestyNotice, EXPECTED_HONESTY);
    assert.equal(report.provenReadyCount, 10);
    assert.equal(report.totalRules, 10);
    assert.deepEqual(report.totals, { tp: 800, fp: 0, tn: 800, fn: 0 });
    assert.equal(report.overallPrecision, 1);
    assert.equal(report.overallRecall, 1);
    assert.equal(report.overallFalsePositiveRate, 0);
    assert.equal(report.crashes, 0);
    assert.ok(elapsedMs < 5000, `expected <5000ms calibration runtime, got ${elapsedMs}ms`);
    assert.ok(typeof report.durationMs === 'number' && report.durationMs >= 0 && report.durationMs < 5000);

    const expectedProvers = [
      'go-ast-prover',
      'rust-ast-prover',
      'java-ast-prover',
      'csharp-ast-prover',
      'terraform-iac-prover',
      'k8s-iac-prover',
      'sql-migration-prover',
      'pkg-supply-chain-prover',
      'web-posture-auditor',
      'staging-integrity-verifier',
    ];
    assert.deepEqual(report.rules.map((r) => r.prover), expectedProvers);

    for (const rule of report.rules) {
      assert.equal(rule.positiveCases, 80, `${rule.prover} positiveCases`);
      assert.equal(rule.negativeCases, 80, `${rule.prover} negativeCases`);
      assert.equal(rule.tp, 80, `${rule.prover} tp`);
      assert.equal(rule.fp, 0, `${rule.prover} fp`);
      assert.equal(rule.tn, 80, `${rule.prover} tn`);
      assert.equal(rule.fn, 0, `${rule.prover} fn`);
      assert.equal(rule.crashes, 0, `${rule.prover} crashes`);
      assert.equal(rule.controlPair, true, `${rule.prover} controlPair`);
      assert.equal(rule.meetsSovereign95Bound, true, `${rule.prover} meetsSovereign95Bound`);
      assert.ok(rule.wilsonLowerBound >= 0.95, `${rule.prover} wilsonLowerBound=${rule.wilsonLowerBound} < 0.95`);
    }
  });

  it('produces distinct synthetic control samples and zero real CVE identifiers across all 10 provers', async () => {
    const { PROVER_SPECS } = await loadHarness();
    const cveRe = /\bCVE-\d{4}-\d{4,}\b/i;
    for (const spec of PROVER_SPECS) {
      const seenPos = new Set();
      const seenNeg = new Set();
      for (let i = 0; i < 80; i += 1) {
        const pair = spec.build(i);
        const posStr = typeof pair.pos === 'string' ? pair.pos : JSON.stringify(pair.pos);
        const negStr = typeof pair.neg === 'string' ? pair.neg : JSON.stringify(pair.neg);
        assert.equal(cveRe.test(posStr), false, `real CVE ID forbidden in ${spec.id} positive`);
        assert.equal(cveRe.test(negStr), false, `real CVE ID forbidden in ${spec.id} negative`);
        assert.notEqual(posStr, negStr, `${spec.id} pair ${i} positive must differ from negative`);
        seenPos.add(posStr);
        seenNeg.add(negStr);
      }
      assert.equal(seenPos.size, 80, `${spec.id} must produce 80 distinct positive samples`);
      assert.equal(seenNeg.size, 80, `${spec.id} must produce 80 distinct negative samples`);
    }
  });

  it('CLI --out writes deterministic JSON proof and leaves zero temp leaks', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-polyglot-cal-'));
    const outFile = path.join(tmpDir, 'nested', 'polyglot-calibration-proof.json');
    try {
      const res = spawnSync(process.execPath, [SCRIPT_PATH, '--trials', '80', '--out', outFile, '--json'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      });
      assert.equal(res.status, 0, `expected exit 0, got ${res.status}: ${res.stderr}`);
      assert.equal(fs.existsSync(outFile), true, 'expected --out file to be written');

      const fromFile = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      const fromStdout = JSON.parse(res.stdout);
      assert.equal(fromFile.verdict, 'PASSED');
      assert.equal(fromFile.provenReadyCount, 10);
      assert.deepEqual(fromFile.totals, { tp: 800, fp: 0, tn: 800, fn: 0 });
      assert.equal(fromFile.honestyNotice, EXPECTED_HONESTY);
      assert.equal(fromStdout.verdict, 'PASSED');
      assert.equal(fromStdout.crashes, 0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    assert.equal(fs.existsSync(tmpDir), false, 'temporary output directory must be completely removed');
  });

  it('fail-closed control: invalid --trials 0 returns NOT CHECKED and exits with code 2 without writing --out', async () => {
    const { runPolyglotCalibration } = await loadHarness();
    const direct = runPolyglotCalibration({ trials: 0 });
    assert.equal(direct.verdict, 'NOT CHECKED');
    assert.equal(direct.ok, false);
    assert.match(direct.reason, /Invalid --trials/i);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-polyglot-cal-bad-'));
    const outFile = path.join(tmpDir, 'should-not-exist.json');
    try {
      for (const badArgs of [['--trials', '0', '--out', outFile], ['--trials=-3'], ['--trials=abc'], ['--unknown-flag']]) {
        const cli = spawnSync(process.execPath, [SCRIPT_PATH, ...badArgs], {
          cwd: REPO_ROOT,
          encoding: 'utf8',
        });
        assert.equal(cli.status, 2, `expected exit 2 for ${badArgs.join(' ')}, got ${cli.status}`);
        assert.match(cli.stderr, /NOT CHECKED/i);
      }
      assert.equal(fs.existsSync(outFile), false, 'fail-closed CLI must not write --out on invalid --trials');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    assert.equal(fs.existsSync(tmpDir), false, 'temporary directory must be completely removed');
  });
});
