'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.resolve(__dirname, '..');
const standing = require(path.join(ROOT, 'src', 'core', 'rule-standing.js'));
const { calibrateSovereignProvers, scanRealCorpusDirectory } = require(path.join(ROOT, 'src', 'core', 'sovereign-calibration.js'));
const { evaluateSovereignPolicyDecision } = require(path.join(ROOT, 'src', 'core', 'sovereign-policy.js'));
const { verifyInvariantPack } = require(path.join(ROOT, 'src', 'core', 'invariant-sdk.js'));

const PROOF_PATH = path.join(ROOT, 'artifacts', 'sovereign-calibration-proof.json');

afterEach(() => standing._resetCache());

describe('Sovereign AST/CFG Prover Calibration Engine', () => {
  it('calibrates 20 core AST/CFG prover rules deterministically in <2s with 0 FP and LB >= 0.95', () => {
    const start = Date.now();
    const first = calibrateSovereignProvers();
    const elapsedMs = Date.now() - start;
    const second = calibrateSovereignProvers();

    assert.ok(elapsedMs < 2000, `calibration took ${elapsedMs}ms (budget <2000ms)`);
    assert.deepEqual(first, second, 'calibration must be 100% deterministic');
    assert.ok(first.provenReadyCount >= 20, `expected >= 20 proven-ready provers, got ${first.provenReadyCount}`);
    assert.equal(first.provenReadyCount, first.totalRulesCalibrated);
    assert.equal(first.syntheticControlSuite.totals.fp, 0, 'zero false positives across all negative controls');
    assert.equal(first.syntheticControlSuite.totals.fn, 0, 'zero false negatives across all positive controls');
    assert.equal(first.syntheticControlSuite.overallPrecision, 1);
    assert.equal(first.syntheticControlSuite.overallRecall, 1);
    assert.equal(first.externalRealCorpus.status, 'not-checked', 'omitted real corpus must report not-checked');

    for (const r of first.syntheticControlSuite.rules) {
      assert.ok(r.n >= 75, `${r.ruleId}: expected n >= 75, got ${r.n}`);
      assert.equal(r.fp, 0, `${r.ruleId}: unexpected false positives`);
      assert.equal(r.recall, 1, `${r.ruleId}: expected recall 1.0`);
      assert.ok(r.wilsonLowerBound >= standing.PROVEN_BOUND, `${r.ruleId}: LB ${r.wilsonLowerBound} < ${standing.PROVEN_BOUND}`);
      assert.equal(r.controlPair, true);
      assert.equal(r.meetsSovereign95Bound, true);
    }
  });

  it('scans a real directory via externalRealCorpus separately with zero crashes', () => {
    const tmp = makeTempDir('gt-real-corpus-');
    fs.writeFileSync(path.join(tmp, 'clean.js'), 'function ok(a, b) { return a + b; }\nmodule.exports = { ok };\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'vuln.php'), '<?php global $wpdb; $wpdb->query("SELECT * FROM t WHERE id = " . $_GET["id"]);\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'vuln.py'), 'import yaml\ndef bad(raw):\n    return yaml.load(raw)\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'bad.sql'), 'ALTER TABLE users ADD COLUMN role TEXT NOT NULL;\n', 'utf8');
    fs.mkdirSync(path.join(tmp, 'node_modules', 'ignored-pkg'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'node_modules', 'ignored-pkg', 'skip.php'), '<?php global $wpdb; $wpdb->query($_GET["x"]);\n', 'utf8');

    const rc = scanRealCorpusDirectory(tmp);
    assert.equal(rc.status, 'checked');
    assert.equal(rc.crashes, 0);
    assert.equal(rc.filesScanned, 4, 'must skip node_modules via WALK_EXCLUDES');
    assert.equal(rc.byProver['ast-php'], 1);
    assert.equal(rc.byProver['ast-python'], 1);
    assert.equal(rc.byProver['ast-sql-ddl'], 1);
    assert.equal(rc.byProver['cfg-taint'], 0);
  });

  it('committed artifacts/sovereign-calibration-proof.json matches live calibration output', () => {
    const proof = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const live = calibrateSovereignProvers();

    assert.match(proof.commitSha, /^[0-9a-f]{7,40}$/);
    assert.ok(proof.generatedAt && !Number.isNaN(Date.parse(proof.generatedAt)));
    assert.ok(proof.provenReadyCount >= 20);
    assert.equal(proof.provenReadyCount, live.provenReadyCount);
    assert.deepEqual(proof.thresholds, live.thresholds);
    assert.deepEqual(proof.syntheticControlSuite, live.syntheticControlSuite);
    assert.equal(proof.externalRealCorpus.status, 'not-checked');
  });
});

describe('Sovereign Verified-Prover Policy Profile (fail-closed control pairs)', () => {
  const emptyLedger = { schemaVersion: 1, counts: { proven: 0, warning: 0, unproven: 0, total: 0 }, rules: [] };
  const provenLedger = {
    schemaVersion: 1,
    counts: { proven: 1, warning: 0, unproven: 0, total: 1 },
    rules: [{ ruleId: 'security:proven-ledger-rule', module: 'security', tp: 85, fp: 0, controlPairs: 1 }],
  };

  it('blocks a ledger-proven rule regardless of allowVerifiedProvers', () => {
    const decision = evaluateSovereignPolicyDecision(
      { ruleId: 'security:proven-ledger-rule', module: 'security' },
      { ledger: provenLedger, allowVerifiedProvers: false },
    );
    assert.equal(decision.effect, 'block');
    assert.equal(decision.basis, 'ledger-proven');
    assert.ok(decision.wilsonLowerBound >= 0.95);
  });

  it('blocks a calibration-verified AST prover when allowVerifiedProvers is true, downgrades when false', () => {
    const calibration = calibrateSovereignProvers();
    const finding = { ruleId: 'taint:sql-query', module: 'crossFileTaint' };

    const optedIn = evaluateSovereignPolicyDecision(finding, {
      ledger: emptyLedger,
      calibration,
      allowVerifiedProvers: true,
    });
    assert.equal(optedIn.effect, 'block');
    assert.equal(optedIn.basis, 'calibration-verified-prover');
    assert.ok(optedIn.wilsonLowerBound >= 0.95);

    const optedOut = evaluateSovereignPolicyDecision(finding, {
      ledger: emptyLedger,
      calibration,
      allowVerifiedProvers: false,
    });
    assert.notEqual(optedOut.effect, 'block');
    assert.equal(optedOut.basis, 'unproven-downgraded');

    const allowlisted = evaluateSovereignPolicyDecision(finding, {
      ledger: emptyLedger,
      calibration,
      sovereignPolicy: { verifiedProvers: ['taint:sql-query'] },
    });
    assert.equal(allowlisted.effect, 'block');
    assert.equal(allowlisted.basis, 'calibration-verified-prover');
  });

  it('ALWAYS refuses to block noisy, under-sampled, or missing-control-pair rules even when allowVerifiedProvers is true', () => {
    const badCalibration = {
      rules: [
        // High FP rate (>= 5%): 95 TP, 5 FP -> fp/n = 0.05, LB < 0.95
        { ruleId: 'noisy:high-fp', tp: 95, fp: 5, n: 100, controlPair: true },
        // Below 0.95 Wilson lower bound: 70 TP, 0 FP -> LB = 0.948
        { ruleId: 'noisy:low-lb', tp: 70, fp: 0, n: 70, controlPair: true },
        // Missing control pair despite high TP
        { ruleId: 'noisy:no-cp', tp: 100, fp: 0, n: 100, controlPair: false },
        // Spoofed wilsonLowerBound field with noisy tp/fp
        { ruleId: 'noisy:spoofed', tp: 80, fp: 10, n: 90, wilsonLowerBound: 0.99, controlPair: true },
      ],
    };

    for (const r of badCalibration.rules) {
      const dec = evaluateSovereignPolicyDecision(
        { ruleId: r.ruleId },
        { ledger: emptyLedger, calibration: badCalibration, allowVerifiedProvers: true },
      );
      assert.notEqual(dec.effect, 'block', `${r.ruleId} must NEVER block`);
      assert.equal(dec.basis, 'unproven-downgraded');
    }
  });

  it('blocks a control-pair verified custom AST invariant and refuses an unverified custom invariant', () => {
    const pack = {
      name: 'acme-banking-invariants',
      rules: [
        {
          id: 'acme:no-legacy-crypto',
          kind: 'forbid-import',
          modules: ['legacy-md5'],
          controlPair: {
            vulnerable: { code: "const md5 = require('legacy-md5');" },
            safe: { code: "const crypto = require('node:crypto');" },
          },
        },
        {
          id: 'acme:unverified-rule',
          kind: 'forbid-import',
          modules: ['bad-mod'],
        },
      ],
    };
    const verifiedPack = verifyInvariantPack(pack);

    const goodDec = evaluateSovereignPolicyDecision(
      { ruleId: 'acme:no-legacy-crypto' },
      { ledger: emptyLedger, customInvariants: verifiedPack },
    );
    assert.equal(goodDec.effect, 'block');
    assert.equal(goodDec.basis, 'custom-invariant-verified');

    const badDec = evaluateSovereignPolicyDecision(
      { ruleId: 'acme:unverified-rule' },
      { ledger: emptyLedger, customInvariants: verifiedPack },
    );
    assert.notEqual(badDec.effect, 'block');
    assert.equal(badDec.effect, 'warn');
    assert.equal(badDec.basis, 'unproven-downgraded');
  });
});
