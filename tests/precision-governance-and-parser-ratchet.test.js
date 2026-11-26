'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const { actionableMetricsForRule, actionableSummary } = require('../src/core/rule-standing');
const { standingLines } = require('../src/core/rule-standing-report');
const {
  LEGACY_REGEX_SECURITY_MODULES,
  classifySecurityModule,
  auditSecurityParserArchitecture,
} = require('../src/core/parser-architecture-ratchet');

describe('Actionable vs Acceptable Precision Honesty (rule-standing)', () => {
  it('separates real blocking bugs from acceptable findings so acceptable verdicts never inflate actionable precision', () => {
    const inflatedRule = {
      ruleId: 'style:noisy-rule',
      standing: 'unproven',
      n: 100,
      tp: 100,
      fp: 0,
      lowerBound: 0.963,
      controlPair: true,
      judged: [{ source: 'estate-a', judgedOn: '2026-11-26', n: 100, real: 5, acceptable: 95, falsePositive: 0 }],
    };
    const m = actionableMetricsForRule(inflatedRule);
    assert.strictEqual(m.n, 100);
    assert.strictEqual(m.real, 5);
    assert.strictEqual(m.acceptable, 95);
    assert.strictEqual(m.fp, 0);
    assert.strictEqual(m.actionableRate, 0.05);
    assert.strictEqual(m.nonActionableRate, 0.95);
    assert.strictEqual(m.inflatedByAcceptable, true);
    assert.ok(m.actionableLowerBound < 0.05, 'Wilson lower bound on 5/100 real must stay below 0.05');

    // Control: genuinely actionable rule (80 real, 0 acceptable, 0 fp)
    const genuineRule = {
      ruleId: 'security:sqli-ast',
      standing: 'proven',
      n: 80,
      tp: 80,
      fp: 0,
      lowerBound: 0.9542,
      controlPair: true,
      judged: [{ source: 'estate-a', judgedOn: '2026-11-26', n: 80, real: 80, acceptable: 0, falsePositive: 0 }],
    };
    const g = actionableMetricsForRule(genuineRule);
    assert.strictEqual(g.actionableRate, 1);
    assert.strictEqual(g.nonActionableRate, 0);
    assert.strictEqual(g.inflatedByAcceptable, false);
    assert.ok(g.actionableLowerBound >= 0.95);

    const summary = actionableSummary({ rules: [inflatedRule, genuineRule] });
    assert.strictEqual(summary.judgedRules, 2);
    assert.strictEqual(summary.inflatedRules, 1);
    assert.strictEqual(summary.real, 85);
    assert.strictEqual(summary.acceptable, 95);
    assert.strictEqual(summary.n, 180);

    const lines = standingLines({ rules: [inflatedRule, genuineRule] });
    assert.ok(
      lines.some((l) => l.includes('actionable precision (real-only, excluding acceptable): 85/180')),
      `expected real-only actionable precision line in report, got:\n${lines.join('\n')}`,
    );
  });
});

describe('Architectural Ratchet — No New Regex-Based Security Modules', () => {
  it('repository has zero unapproved regex security modules and all 14 AST-backed security modules register cleanly', () => {
    const audit = auditSecurityParserArchitecture(ROOT);
    assert.strictEqual(audit.status, 'checked');
    assert.deepStrictEqual(audit.violations, [], `Unapproved regex security module(s): ${JSON.stringify(audit.violations)}`);
    assert.deepStrictEqual(audit.staleMissing, [], `Deleted legacy entries still in allowlist: ${JSON.stringify(audit.staleMissing)}`);
    assert.deepStrictEqual(audit.migrated, [], `Already-migrated modules must be removed from LEGACY_REGEX_SECURITY_MODULES: ${JSON.stringify(audit.migrated)}`);
    const expectedAstBacked = [
      'auth-bypass.js',
      'bash-safety.js',
      'ci-security.js',
      'cookie-security.js',
      'cross-file-taint.js',
      'dockerfile.js',
      'prompt-safety.js',
      'redos.js',
      'secret-rotation.js',
      'secrets.js',
      'security.js',
      'sql-migrations.js',
      'ssrf.js',
      'terraform.js',
      'tls-security.js',
    ];
    for (const mod of expectedAstBacked) {
      assert.ok(audit.astBacked.includes(mod), `${mod} must remain classified as AST-backed`);
    }
  });

  it('control pair: planting a new regex security module FAILS; planting an AST-backed security module PASSES', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-parser-ratchet-'));
    try {
      const modDir = path.join(tmp, 'src', 'modules');
      fs.mkdirSync(modDir, { recursive: true });

      // Positive control (violation): brand-new regex security module without AST import
      fs.writeFileSync(path.join(modDir, 'sql-regex-detector.js'), [
        'const fs = require("fs");',
        'function scan(f) { return /SELECT\\s+\\*/.test(fs.readFileSync(f, "utf8")); }',
        'module.exports = { scan };',
      ].join('\n'));

      // Negative control (clean): brand-new AST-backed security module
      fs.writeFileSync(path.join(modDir, 'sql-ast-prover.js'), [
        'const { ParseIndex } = require("../core/parse-index");',
        'function scan(f) { return new ParseIndex().parse(f); }',
        'module.exports = { scan };',
      ].join('\n'));

      const audit = auditSecurityParserArchitecture(tmp, { legacyAllowlist: [] });
      assert.strictEqual(audit.status, 'checked');
      assert.strictEqual(audit.violations.length, 1);
      assert.strictEqual(audit.violations[0].file, 'src/modules/sql-regex-detector.js');
      assert.deepStrictEqual(audit.astBacked, ['sql-ast-prover.js']);
      assert.strictEqual(classifySecurityModule('sql-regex-detector.js', fs.readFileSync(path.join(modDir, 'sql-regex-detector.js'), 'utf8')), 'regex-scanner');
      assert.strictEqual(classifySecurityModule('sql-ast-prover.js', fs.readFileSync(path.join(modDir, 'sql-ast-prover.js'), 'utf8')), 'ast-backed');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('legacy allowlist stays strictly bounded (<= 2) and sorted', () => {
    const sorted = [...LEGACY_REGEX_SECURITY_MODULES].sort();
    assert.deepStrictEqual([...LEGACY_REGEX_SECURITY_MODULES], sorted);
    assert.ok(LEGACY_REGEX_SECURITY_MODULES.length <= 2, `Expected <= 2 legacy regex modules, got ${LEGACY_REGEX_SECURITY_MODULES.length}`);
  });
});
