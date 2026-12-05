'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const { TestResult } = require(path.join(ROOT, 'src', 'core', 'runner.js'));
const standing = require(path.join(ROOT, 'src', 'core', 'rule-standing.js'));
const {
  normalizeSovereignRuleId,
  applyUnifiedSovereignStanding,
  _resetCalibrationCache,
} = require(path.join(ROOT, 'src', 'core', 'sovereign-runner-bridge.js'));

const CLI = path.join(ROOT, 'bin', 'gatetest.js');
const DEMO_DIR = path.join(ROOT, 'demos', 'sovereign-100k');

function withTmp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sov-unified-'));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

afterEach(() => {
  standing._resetCache();
  _resetCalibrationCache();
});

describe('unified Sovereign standing bridge (runner.js <-> sovereign-policy.js)', () => {
  it('normalizes cross-file-taint sink rule IDs cleanly while preserving wp-php/bash/sql IDs', () => {
    assert.equal(normalizeSovereignRuleId('taint:sink:sql-query'), 'taint:sql-query');
    assert.equal(normalizeSovereignRuleId('cross-file-taint:sink:eval'), 'taint:code-eval');
    assert.equal(normalizeSovereignRuleId('cross-file-taint:sink:exec'), 'taint:shell-exec');
    assert.equal(normalizeSovereignRuleId('taint:sink:redirect'), 'taint:open-redirect');
    assert.equal(normalizeSovereignRuleId('wp-php:wpdb-sqli'), 'wp-php:wpdb-sqli');
    assert.equal(normalizeSovereignRuleId('bash-safety:pipe-to-shell'), 'bash-safety:pipe-to-shell');
    assert.equal(normalizeSovereignRuleId('sql:unsafe-migration-lock'), 'sql:unsafe-migration-lock');
  });

  it('Phase 1: sovereign TestResult blocks ledger-proven rules and keeps calibration-only AST/CFG provers advisory until judged', () => {
    const r = new TestResult('php', { blockThreshold: 0.7, sovereign: true });
    r.addCheck('wp-php:wpdb-sqli', false, {
      severity: 'error',
      file: 'wordpress/acme-plugin.php',
      line: 12,
      message: 'Unsanitized $_GET flows to $wpdb->get_results',
      confidence: 0.95,
    });
    r.addCheck('taint:sink:sql-query:api/users.js:13', false, {
      severity: 'error',
      file: 'api/users.js',
      line: 13,
      message: 'Untrusted req.query.id reaches db.query',
      confidence: 0.95,
    });
    r.addCheck('bash-safety:pipe-to-shell:scripts/install.sh:2', false, {
      severity: 'error',
      file: 'scripts/install.sh',
      line: 2,
      message: 'curl piped directly to sh',
      confidence: 0.95,
    });

    assert.equal(r.blockingErrorChecks.length, 1);
    assert.equal(r.blockingErrorChecks[0].name, 'taint:sink:sql-query:api/users.js:13');
    for (const c of r.checks) {
      if (c.name.startsWith('taint:sink:sql-query:')) {
        assert.equal(c.severity, 'error');
        assert.equal(c.standing.state, 'proven');
        assert.equal(c.standing.basis, 'ledger-proven');
        assert.equal(c.standing.enforced, true);
        assert.equal(c.standing.effect, 'block');
      } else {
        assert.equal(c.severity, 'warning');
        assert.equal(c.standing.state, 'warning');
        assert.equal(c.standing.basis, 'unproven-downgraded');
        assert.equal(c.standing.enforced, true);
        assert.equal(c.standing.effect, 'warn');
      }
    }
  });

  it('negative control: sovereign TestResult downgrades unproven rules to non-blocking NOT CHECKED', () => {
    const r = new TestResult('codeQuality', { blockThreshold: 0.7, sovereign: true });
    r.addCheck('quality:unproven-heuristic:src/a.js:5', false, {
      severity: 'error',
      file: 'src/a.js',
      line: 5,
      message: 'Heuristic style finding',
      confidence: 0.95,
    });

    assert.equal(r.blockingErrorChecks.length, 0);
    const [check] = r.checks;
    assert.equal(check.severity, 'info');
    assert.equal(check.notChecked, true);
    assert.equal(check.standingDowngraded, true);
    assert.equal(check.standing.state, 'unproven');
    assert.equal(check.standing.basis, 'unproven-downgraded');
    assert.equal(check.standing.effect, 'not-checked');
  });

  it('negative control: non-sovereign TestResult preserves legacy Stage 0 behavior', () => {
    const r = new TestResult('errorSwallow', { blockThreshold: 0.7 });
    r.addCheck('error-swallow:catch-noop:src/b.js:9', false, {
      severity: 'error',
      file: 'src/b.js',
      line: 9,
      message: 'Empty catch block',
      confidence: 0.95,
    });

    assert.equal(r.blockingErrorChecks.length, 1);
    assert.equal(r.checks[0].severity, 'error');
    assert.equal(r.checks[0].standingDowngraded, undefined);
  });

  it('direct bridge maps warn decision to warning severity and standingDowngraded=true', () => {
    const check = {
      name: 'secrets:leaked-token',
      passed: false,
      severity: 'error',
      file: 'src/env.js',
    };
    const decision = applyUnifiedSovereignStanding(check, {
      moduleName: 'secrets',
      ruleId: 'secrets:leaked-token',
      calibration: { syntheticControlSuite: { rules: [] } },
    });
    assert.equal(decision.effect, 'warn');
    assert.equal(check.severity, 'warning');
    assert.equal(check.standingDowngraded, true);
    assert.equal(check.standing.state, 'warning');
    assert.equal(check.standing.effect, 'warn');
  });
});

describe('live CLI bin/gatetest.js --sovereign unified parity', () => {
  it('Phase 1: reports wp-php:wpdb-sqli and wp-php:unauth-ajax-mutation on demos/sovereign-100k as advisory, never blocking, without ledger standing', () => {
    const res = spawnSync(
      process.execPath,
      [CLI, '--sovereign', '--module', 'php', '--project', DEMO_DIR, '--format', 'json', '--no-artifacts'],
      { cwd: ROOT, encoding: 'utf8', timeout: 30000 },
    );
    assert.equal(res.status, 0, `expected exit 0 (advisory only), got ${res.status}:\n${res.stdout}\n${res.stderr}`);
    const out = JSON.parse(res.stdout.slice(res.stdout.indexOf('{')));
    assert.equal(out.gateStatus, 'PASSED');
    assert.equal(out.counts.errors, 0);
    const advisoryRules = out.issues
      .filter((i) => i.severity !== 'error')
      .map((i) => i.ruleId || i.id);
    assert.ok(advisoryRules.length >= 2, `expected >=2 advisory PHP AST findings, got ${JSON.stringify(advisoryRules)}`);
    assert.ok(advisoryRules.includes('wp-php:wpdb-sqli'), `missing wp-php:wpdb-sqli in ${JSON.stringify(advisoryRules)}`);
    assert.ok(advisoryRules.includes('wp-php:unauth-ajax-mutation'), `missing wp-php:unauth-ajax-mutation in ${JSON.stringify(advisoryRules)}`);
    const reported = JSON.stringify(out);
    assert.ok(reported.includes('wp-php:wpdb-sqli'), 'the finding is still reported');
    assert.ok(reported.includes('wp-php:unauth-ajax-mutation'), 'the finding is still reported');
  });

  it('passes cleanly (0 blocking errors) on a safe WordPress plugin directory', () => withTmp((dir) => {
    fs.writeFileSync(
      path.join(dir, 'safe-plugin.php'),
      '<?php\n$id = absint($_GET["id"]);\n$wpdb->get_results($wpdb->prepare("SELECT * FROM wp_posts WHERE ID = %d", $id));\n',
      'utf8',
    );
    const res = spawnSync(
      process.execPath,
      [CLI, '--sovereign', '--module', 'php', '--project', dir, '--format', 'json', '--no-artifacts'],
      { cwd: ROOT, encoding: 'utf8', timeout: 30000 },
    );
    assert.equal(res.status, 0, `expected exit 0 on clean PHP, got ${res.status}:\n${res.stdout}\n${res.stderr}`);
    const out = JSON.parse(res.stdout.slice(res.stdout.indexOf('{')));
    assert.equal(out.counts.errors, 0);
  }));
});

describe('measure-unified-precision.mjs honest non-vacuous precision math', () => {
  it('flags deaf scanner with falsePositiveRate=null when blockingTotal === 0', async () => {
    const mod = await import(pathToFileURL(path.join(ROOT, 'scripts', 'measure-unified-precision.mjs')).href);
    const deaf = mod.summarizeLiveCorpus([
      { filesScanned: 100, blocking: 0, truePositives: 0, falsePositives: 0, advisory: 4 },
    ]);
    assert.equal(deaf.blockingTotal, 0);
    assert.equal(deaf.falsePositiveRate, null);
    assert.equal(deaf.deafScannerDetected, true);
    assert.equal(deaf.meetsSovereignCeiling, false);
  });

  it('computes exact fp / blockingTotal and enforces non-vacuous >=5 TP & <5% FP ceiling', async () => {
    const mod = await import(pathToFileURL(path.join(ROOT, 'scripts', 'measure-unified-precision.mjs')).href);
    const healthy = mod.summarizeLiveCorpus([
      { filesScanned: 6, blocking: 3, truePositives: 3, falsePositives: 0, advisory: 0 },
      { filesScanned: 170, blocking: 9, truePositives: 9, falsePositives: 0, advisory: 0 },
    ]);
    assert.equal(healthy.blockingTotal, 12);
    assert.equal(healthy.truePositives, 12);
    assert.equal(healthy.falsePositives, 0);
    assert.equal(healthy.falsePositiveRate, 0);
    assert.equal(healthy.deafScannerDetected, false);
    assert.equal(healthy.meetsSovereignCeiling, true);

    const noisy = mod.summarizeLiveCorpus([
      { filesScanned: 50, blocking: 10, truePositives: 9, falsePositives: 1, advisory: 0 },
    ]);
    assert.equal(noisy.falsePositiveRate, 0.1);
    assert.equal(noisy.deafScannerDetected, false);
    assert.equal(noisy.meetsSovereignCeiling, false);
  });
});
