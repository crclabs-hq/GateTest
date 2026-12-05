'use strict';

const { describe, it } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  evaluateMutationNightlyResult,
  planMutationNightlyBudget,
  auditMutationSandboxCleanliness,
} = require('../src/core/mutation-nightly-contract');

function withTempSandbox(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f2-audit-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('GT-F.2 evaluateMutationNightlyResult — three-state honesty & control pairs', () => {
  it('passes when score stays within maxDropPct and excludes skipped from denominator', () => {
    const res = evaluateMutationNightlyResult({
      killed: 85, survived: 10, timedOut: 5, errors: 0, skipped: 12,
      baselineScore: 86, maxDropPct: 2, minMutants: 10,
    });
    assert.strictEqual(res.status, 'PASSED');
    assert.strictEqual(res.totalEvaluated, 100);
    assert.strictEqual(res.scorePct, 85);
    assert.strictEqual(res.deltaPct, -1);
    assert.strictEqual(res.skipped, 12);
    assert.deepStrictEqual(res.reasons, []);
  });

  it('handles exact maxDropPct boundary without floating-point false blocks', () => {
    const res = evaluateMutationNightlyResult({
      killed: 803, survived: 197, timedOut: 0, errors: 0, skipped: 0,
      baselineScore: 82.3, maxDropPct: 2, minMutants: 10,
    });
    assert.strictEqual(res.status, 'PASSED');
    assert.strictEqual(res.scorePct, 80.3);
    assert.strictEqual(res.deltaPct, -2);
  });

  it('blocks when timeouts depress score below baselineScore - maxDropPct', () => {
    const res = evaluateMutationNightlyResult({
      killed: 75, survived: 15, timedOut: 10, errors: 0, skipped: 0,
      baselineScore: 80, maxDropPct: 2, minMutants: 10,
    });
    assert.strictEqual(res.status, 'BLOCKED');
    assert.strictEqual(res.totalEvaluated, 100);
    assert.strictEqual(res.scorePct, 75);
    assert.strictEqual(res.deltaPct, -5);
    assert.ok(res.reasons.some((r) => r.includes('dropped 5%')));
  });

  it('blocks when any critical security-guard mutant survives even with high score', () => {
    const res = evaluateMutationNightlyResult({
      killed: 99, survived: 1, timedOut: 0, errors: 0, skipped: 0,
      baselineScore: 80, maxDropPct: 2, minMutants: 10,
      criticalSurvivors: ['src/core/auth.js:42:negate-conditional'],
    });
    assert.strictEqual(res.status, 'BLOCKED');
    assert.strictEqual(res.scorePct, 99);
    assert.ok(res.reasons.some((r) => r.includes('critical security-guard')));
  });

  it('returns NOT CHECKED when execution errors occurred or evaluated mutants < minMutants', () => {
    const withErrors = evaluateMutationNightlyResult({
      killed: 100, survived: 0, timedOut: 0, errors: 1, skipped: 0, baselineScore: 80,
    });
    assert.strictEqual(withErrors.status, 'NOT CHECKED');
    assert.ok(withErrors.reasons.some((r) => r.includes('execution error')));

    const tooFew = evaluateMutationNightlyResult({
      killed: 9, survived: 0, timedOut: 0, errors: 0, skipped: 5, baselineScore: 80, minMutants: 10,
    });
    assert.strictEqual(tooFew.status, 'NOT CHECKED');
    assert.strictEqual(tooFew.totalEvaluated, 9);

    const zeroEval = evaluateMutationNightlyResult({
      killed: 0, survived: 0, timedOut: 0, errors: 0, skipped: 10, baselineScore: 80,
    });
    assert.strictEqual(zeroEval.status, 'NOT CHECKED');
    assert.strictEqual(zeroEval.scorePct, null);
    assert.strictEqual(zeroEval.deltaPct, null);
  });

  it('fails closed to NOT CHECKED on malformed inputs', () => {
    const bad = evaluateMutationNightlyResult({ killed: -1, survived: 10, timedOut: 0, errors: 0, skipped: 0 });
    assert.strictEqual(bad.status, 'NOT CHECKED');
    assert.ok(bad.reasons.length > 0);
    assert.strictEqual(evaluateMutationNightlyResult(null).status, 'NOT CHECKED');
  });
});

describe('GT-F.2 planMutationNightlyBudget — deterministic partitioning & wall-clock bounds', () => {
  it('deterministically partitions target files regardless of input order within wall-clock budget', () => {
    const filesA = ['src/z.js', 'src/a.js', 'src/m.js', 'src/b.js', 'src/c.js', 'src/d.js'];
    const filesB = ['src/c.js', 'src/z.js', 'src/d.js', 'src/a.js', 'src/b.js', 'src/m.js'];
    const planA = planMutationNightlyBudget({ targetFiles: filesA, maxWallClockMs: 300000, perMutantTimeoutMs: 15000, concurrency: 3 });
    const planB = planMutationNightlyBudget({ targetFiles: filesB, maxWallClockMs: 300000, perMutantTimeoutMs: 15000, concurrency: 3 });
    assert.strictEqual(planA.status, 'PASSED');
    assert.deepStrictEqual(planA, planB);
    assert.strictEqual(planA.deferredFiles.length, 0);
    assert.ok(planA.estimatedWallClockMs <= 300000);
    for (const part of planA.partitions) {
      assert.ok(part.estimatedDurationMs <= 300000);
      assert.ok(part.files.every((f) => f.mutantCap >= 1 && f.mutantCap <= planA.maxMutantsPerFile));
    }
  });

  it('caps mutants per file and defers excess files instead of exceeding wall-clock budget', () => {
    const targetFiles = Array.from({ length: 12 }, (_, i) => `src/mod-${String(i).padStart(2, '0')}.js`);
    const plan = planMutationNightlyBudget({
      targetFiles, maxWallClockMs: 45000, perMutantTimeoutMs: 15000, concurrency: 2,
    });
    assert.strictEqual(plan.status, 'PASSED');
    assert.strictEqual(plan.totalMutantBudget, 6);
    assert.strictEqual(plan.scheduledMutants, 6);
    assert.strictEqual(plan.truncated, true);
    assert.strictEqual(plan.deferredFiles.length, 6);
    assert.ok(plan.estimatedWallClockMs <= 45000);
    for (const part of plan.partitions) assert.ok(part.estimatedDurationMs <= 45000);
  });

  it('returns NOT CHECKED when targetFiles is empty or budget cannot fit a single mutant', () => {
    assert.strictEqual(planMutationNightlyBudget({ targetFiles: [] }).status, 'NOT CHECKED');
    const tiny = planMutationNightlyBudget({ targetFiles: ['src/a.js'], maxWallClockMs: 5000, perMutantTimeoutMs: 15000 });
    assert.strictEqual(tiny.status, 'NOT CHECKED');
    assert.deepStrictEqual(tiny.deferredFiles, ['src/a.js']);
    assert.strictEqual(planMutationNightlyBudget({ targetFiles: ['src/a.js'], concurrency: 0 }).status, 'NOT CHECKED');
  });
});

describe('GT-F.2 auditMutationSandboxCleanliness — post-run & post-SIGTERM sandbox guard', () => {
  it('passes cleanly on a sandbox root with unrelated files and symlink safety', () => {
    withTempSandbox((root) => {
      fs.mkdirSync(path.join(root, 'unrelated-cache'), { recursive: true });
      fs.mkdirSync(path.join(root, 'src'), { recursive: true });
      fs.writeFileSync(path.join(root, 'src', 'math.js'), 'module.exports = (a, b) => a - b;\n');
      fs.symlinkSync(root, path.join(root, 'self-link'));
      const res = auditMutationSandboxCleanliness(root);
      assert.strictEqual(res.status, 'PASSED');
      assert.deepStrictEqual(res.leftovers, []);
    });
  });

  it('blocks when gt-mut- / gt-mutate- temp directories or .bak restore artifacts remain', () => {
    withTempSandbox((root) => {
      fs.mkdirSync(path.join(root, 'gt-mut-victim-1'), { recursive: true });
      fs.mkdirSync(path.join(root, 'gt-mutate-sigterm-2'), { recursive: true });
      fs.mkdirSync(path.join(root, 'src'), { recursive: true });
      fs.writeFileSync(path.join(root, 'src', 'math.js.bak'), 'backup');
      const res = auditMutationSandboxCleanliness(root);
      assert.strictEqual(res.status, 'BLOCKED');
      assert.strictEqual(res.leftovers.length, 3);
      assert.deepStrictEqual(
        res.leftovers.map((l) => [l.path, l.kind]),
        [
          ['gt-mut-victim-1', 'temp-sandbox'],
          ['gt-mutate-sigterm-2', 'temp-sandbox'],
          ['src/math.js.bak', 'bak-artifact'],
        ],
      );
    });
  });

  it('respects custom allowedTempPrefixes as a strict control pair', () => {
    withTempSandbox((root) => {
      fs.mkdirSync(path.join(root, 'gt-mut-other'), { recursive: true });
      const quiet = auditMutationSandboxCleanliness(root, { allowedTempPrefixes: ['custom-mut-'] });
      assert.strictEqual(quiet.status, 'PASSED');

      fs.mkdirSync(path.join(root, 'custom-mut-99'), { recursive: true });
      const blocked = auditMutationSandboxCleanliness(root, { allowedTempPrefixes: ['custom-mut-'] });
      assert.strictEqual(blocked.status, 'BLOCKED');
      assert.deepStrictEqual(blocked.leftovers.map((l) => l.name), ['custom-mut-99']);
    });
  });

  it('returns NOT CHECKED when sandboxRoot is missing, non-directory, or invalid', () => {
    assert.strictEqual(auditMutationSandboxCleanliness('').status, 'NOT CHECKED');
    assert.strictEqual(auditMutationSandboxCleanliness(path.join(os.tmpdir(), 'gt-f2-does-not-exist-999')).status, 'NOT CHECKED');
    withTempSandbox((root) => {
      const file = path.join(root, 'not-a-dir.txt');
      fs.writeFileSync(file, 'hello');
      assert.strictEqual(auditMutationSandboxCleanliness(file).status, 'NOT CHECKED');
    });
  });
});
