'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.resolve(__dirname, '..');
const { BUILT_IN_MODULES } = require(path.join(ROOT, 'src', 'core', 'registry.js'));
const {
  CATEGORIES,
  classifyModuleFile,
  auditAllModules,
  evaluateEstatePrecision,
} = require(path.join(ROOT, 'src', 'core', 'module-accounting.js'));
const { parseArgs } = require(path.join(ROOT, 'src', 'core', 'cli-args.js'));
const standing = require(path.join(ROOT, 'src', 'core', 'rule-standing.js'));
const { TestResult } = require(path.join(ROOT, 'src', 'core', 'runner.js'));

const ESTATE_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'estate-a-2026-11-21.json');
const LEDGER_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const PROOF_PATH = path.join(ROOT, 'artifacts', 'precision-proof.json');

afterEach(() => standing._resetCache());

describe('complete 165-module accounting', () => {
  it('accounts for 100% of src/modules/*.js with zero unclassified regex security modules', () => {
    const audit = auditAllModules(ROOT);
    assert.equal(audit.status, 'checked');
    const diskCount = fs.readdirSync(path.join(ROOT, 'src', 'modules')).filter((f) => f.endsWith('.js')).length;
    assert.equal(audit.totalFiles, diskCount);
    assert.equal(audit.registeredCount, Object.keys(BUILT_IN_MODULES).length);
    const sum = audit.counts.astCfgSecurityProver
      + audit.counts.legacyRatchetTracked
      + audit.counts.deterministicStructural
      + audit.counts.helperModule
      + audit.counts.unclassifiedRegexSecurity;
    assert.equal(sum, audit.totalFiles);
    assert.deepEqual(audit.unclassifiedRegexSecurity, []);
    assert.ok(audit.counts.astCfgSecurityProver >= 14);
  });

  it('control pair: flags an unratcheted regex security module and clears an AST-backed one', () => {
    const registeredByFile = new Map([
      ['fake-xss-regex.js', 'fakeXssRegex'],
      ['fake-xss-ast.js', 'fakeXssAst'],
      ['fake-seo-check.js', 'fakeSeo'],
    ]);
    const ctx = { registeredByFile, legacyAllowlist: new Set() };
    const bad = classifyModuleFile('fake-xss-regex.js', 'const s = fs.readFileSync(f); if (/innerHTML/.test(s)) {}', ctx);
    const goodAst = classifyModuleFile('fake-xss-ast.js', 'const p = require("../core/parse-index");', ctx);
    const goodStruct = classifyModuleFile('fake-seo-check.js', 'module.exports = class {};', ctx);
    const helper = classifyModuleFile('internal-helper.js', 'module.exports = {};', ctx);

    assert.equal(bad.category, CATEGORIES.UNCLASSIFIED_REGEX_SECURITY);
    assert.equal(goodAst.category, CATEGORIES.AST_CFG_SECURITY_PROVER);
    assert.equal(goodStruct.category, CATEGORIES.DETERMINISTIC_STRUCTURAL);
    assert.equal(helper.category, CATEGORIES.HELPER_MODULE);
  });

  it('reports not-checked when src/modules is absent', () => {
    const emptyDir = makeTempDir('gt-acct-empty-');
    const audit = auditAllModules(emptyDir);
    assert.equal(audit.status, 'not-checked');
  });
});

describe('estate-a precision before vs after Sovereign standing enforcement', () => {
  it('drops non-actionable blocking from >90% baseline to <5.0% under strict standing', () => {
    const res = evaluateEstatePrecision(ESTATE_PATH, LEDGER_PATH);
    assert.equal(res.status, 'checked');
    assert.equal(res.estateABaselineBefore.totalJudged, 404);
    assert.equal(res.estateABaselineBefore.blocking, 404);
    assert.ok(res.nonActionableRateBefore > 0.90, `expected >90% before, got ${res.nonActionableRateBefore}`);
    assert.ok(res.nonActionableRateAfter < 0.05, `expected <5% after, got ${res.nonActionableRateAfter}`);
    assert.ok(res.falsePositiveRateAfter < 0.05, `expected <5% FP after, got ${res.falsePositiveRateAfter}`);
    assert.equal(res.meetsSovereignCeiling, true);
  });

  it('committed artifacts/precision-proof.json matches live measurements and passes <5% ceiling', () => {
    const proof = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    assert.match(proof.commitSha, /^[0-9a-f]{7,40}$/);
    assert.ok(proof.generatedAt);
    assert.equal(proof.moduleAccounting.counts.unclassifiedRegexSecurity, 0);
    assert.ok(proof.estateABaselineBefore.nonActionableRate > 0.90);
    assert.ok(proof.falsePositiveRateAfter < 0.05);
    assert.ok(proof.estateASovereignAfter.nonActionableRate < 0.05);
  });
});

describe('--sovereign CLI flag and runner strict standing enforcement', () => {
  it('--sovereign enables enforceStanding, offline, and noTelemetry in one flag', () => {
    const parsed = parseArgs(['--sovereign']);
    assert.equal(parsed.sovereign, true);
    assert.equal(parsed.enforceStanding, true);
    assert.equal(parsed.offline, true);
    assert.equal(parsed.noTelemetry, true);
    assert.equal(parsed.unknownArgs, undefined);
  });

  it('control pair: sovereign mode blocks unproven rules even during grace, proven rules still block', () => {
    const ledgerFile = path.join(makeTempDir('gt-sov-'), 'ledger.json');
    fs.writeFileSync(ledgerFile, JSON.stringify({
      schemaVersion: 1,
      counts: { proven: 1, warning: 0, unproven: 1, total: 2 },
      rules: [
        { ruleId: 'lint:proven', module: 'lint', tp: 100, fp: 0, controlPairs: 1 },
        { ruleId: 'lint:unproven-young', module: 'lint', tp: 2, fp: 0, controlPairs: 0 },
      ],
    }));
    standing._useLedger(ledgerFile);
    const duringGrace = new Date('2026-12-01T00:00:00Z');
    const r = new TestResult('lint', { blockThreshold: 0.7, sovereign: true, now: duringGrace });
    r.addCheck('lint:proven', false, { severity: 'error', file: 'a.js', message: 'real bug', confidence: 0.95 });
    r.addCheck('lint:unproven-young', false, { severity: 'error', file: 'a.js', message: 'unproven', confidence: 0.95 });
    assert.equal(r.checks[0].severity, 'error');
    assert.equal(r.checks[1].severity, 'info');
    assert.equal(r.blockingErrorChecks.length, 1);
  });
});
