'use strict';

// Control-pair tests for Gate Audit P1 Batch B (P1-1, P1-4, P1-6) + P2-6/P2-7:
//  - P1-1: compact-reporter surfaces crashed/skipped modules & unread files;
//          MCP formatScanResult / verify_fix never report PASSED / FIX VERIFIED
//          when modules crashed or nothingChecked is true.
//  - P1-4: auth-bypass respects untrusted marker scope for // auth-public &
//          // no-auth, and scopes router.use('/prefix', auth) by receiver & prefix.
//  - P1-6: ci-security catches continue-on-error: true placed BEFORE run: gatetest,
//          ${{ format(..., github.event.*) }} shell injection, and echo $SECRET | base64;
//          fake-fix-detector catches /* @ts-ignore */ block-comment directives.
//  - P2-6/P2-7: HTML reporter escapes XSS payloads; JUnit reporter omits suppressed
//          & info failures and emits <error> for crashed notCheckedModules.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir } = require('./helpers/tmp-dir');
const { formatCompact } = require('../src/reporters/compact-reporter');
const { HtmlReporter } = require('../src/reporters/html-reporter');
const { JunitReporter } = require('../src/reporters/junit-reporter');
const { GateTestRunner, TestResult } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const AuthBypassModule = require('../src/modules/auth-bypass');
const CiSecurityModule = require('../src/modules/ci-security');
const FakeFixDetectorModule = require('../src/modules/fake-fix-detector');

const ROOT = path.resolve(__dirname, '..');

describe('P1-1: compact-reporter and MCP three-state honesty', () => {
  it('formatCompact surfaces crashed modules, skipped modules, and unread files instead of "none reported" (control: clean run says none reported)', () => {
    const crashedOut = formatCompact({
      gateStatus: 'PARTIAL',
      results: [],
      notCheckedModules: [{ module: 'security', error: 'OOM' }],
      skippedNotChecked: [{ module: 'lint', reason: 'no eslint config' }],
      notChecked: [{ path: 'huge.js', bytes: 9e6 }],
    });
    assert.doesNotMatch(crashedOut, /NOT CHECKED: none reported/);
    assert.match(crashedOut, /module crashed\/failed to load \(1\): security/);
    assert.match(crashedOut, /module skipped \(1\): lint/);
    assert.match(crashedOut, /unread files \(1\): huge\.js/);

    const cleanOut = formatCompact({ gateStatus: 'PASSED', results: [] });
    assert.match(cleanOut, /NOT CHECKED: none reported/);
  });

  it('bin/gatetest-mcp.mjs guards formatScanResult and verify_fix against notCheckedModules / nothingChecked', () => {
    const mcp = fs.readFileSync(path.join(ROOT, 'bin', 'gatetest-mcp.mjs'), 'utf8');
    assert.match(mcp, /result\.gateStatus === 'NOT_CHECKED' \|\| result\.nothingChecked === true/);
    assert.match(mcp, /NOT VERIFIED \(NOT CHECKED\) — scan was incomplete/);
    assert.match(mcp, /const verified = scopedErrors\.length === 0 && !scanIncomplete;/);
  });
});

describe('P1-4: auth-bypass untrusted markers and scoped router.use()', () => {
  it('ignores // no-auth and // auth-public under untrusted scan mode, while honouring them in trusted mode (control pair)', async () => {
    const dir = makeTempDir('gt-p1-auth-');
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'src', 'routes.js'),
        [
          "const express = require('express');",
          'const router = express.Router();',
          "router.delete('/admin/users/:id', (req, res) => { // auth-public",
          '  db.users.delete(req.params.id);',
          '  res.json({ ok: true });',
          '});',
          'module.exports = router;',
        ].join('\n'),
      );

      const runWithTrust = async (untrusted) => {
        const cfg = new GateTestConfig(dir);
        const runner = new GateTestRunner(cfg, { trust: untrusted ? 'untrusted' : 'trusted', quiet: true });
        runner.register('authBypass', new AuthBypassModule());
        const summary = await runner.run(['authBypass']);
        return summary.results[0].checks.filter((c) => !c.passed && c.severity !== 'info');
      };

      const untrustedFindings = await runWithTrust(true);
      assert.ok(untrustedFindings.length > 0, 'untrusted scan must NOT honour // auth-public');

      const trustedFindings = await runWithTrust(false);
      assert.equal(trustedFindings.length, 0, 'control: trusted scan honours // auth-public');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scopes router.use("/admin", requireAuth) by prefix and receiver — never exempting /billing or another router (control: /admin/users stays guarded)', async () => {
    const dir = makeTempDir('gt-p1-router-');
    try {
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'src', 'routes.js'),
        [
          "const express = require('express');",
          'const router = express.Router();',
          'const app = express();',
          "router.use('/admin', requireAuth);",
          "router.delete('/admin/users/:id', (req, res) => { db.del(req.params.id); res.json({ ok: true }); });",
          "router.delete('/billing/invoices/:id', (req, res) => { db.del(req.params.id); res.json({ ok: true }); });",
          "app.delete('/admin/export', (req, res) => { db.dump(); res.json({ ok: true }); });",
          'module.exports = { router, app };',
        ].join('\n'),
      );

      const mod = new AuthBypassModule();
      const res = new TestResult('authBypass');
      await mod.run(res, { projectRoot: dir, files: [path.join(dir, 'src', 'routes.js')] });
      const failed = res.checks.filter((c) => !c.passed && c.severity !== 'info').map((c) => c.message);
      assert.ok(failed.some((m) => m.includes('/billing/invoices/:id')), 'non-matching prefix on same router must be flagged');
      assert.ok(failed.some((m) => m.includes('/admin/export')), 'different router receiver must be flagged');
      assert.ok(!failed.some((m) => m.includes('/admin/users/:id')), 'control: matching prefix on same router stays guarded');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('P1-6: ci-security and fake-fix-detector bypass closures', () => {
  it('ci-security catches continue-on-error BEFORE run: gatetest, format() shell injection, and echo $SECRET | base64 (control: safe env var stays clean)', async () => {
    const dir = makeTempDir('gt-p1-ci-');
    try {
      const wfDir = path.join(dir, '.github', 'workflows');
      fs.mkdirSync(wfDir, { recursive: true });
      fs.writeFileSync(
        path.join(wfDir, 'bad.yml'),
        [
          'name: Bad',
          'on: [pull_request]',
          'permissions:',
          '  contents: read',
          'jobs:',
          '  gate:',
          '    runs-on: ubuntu-latest',
          '    steps:',
          '      - name: Run gate',
          '        continue-on-error: true',
          '        run: npx gatetest --suite quick',
          '      - name: Inject via format',
          '        run: echo "${{ format(\'{0}\', github.event.pull_request.title) }}"',
          '      - name: Exfil secret',
          '        run: echo "$API_SECRET_KEY" | base64',
        ].join('\n'),
      );
      const mod = new CiSecurityModule();
      const res = new TestResult('ciSecurity');
      await mod.run(res, { projectRoot: dir });
      const names = res.checks.filter((c) => !c.passed).map((c) => c.name);
      assert.ok(names.some((n) => n.startsWith('ci-security:soft-fail-gate:')), 'must catch continue-on-error before run: gatetest');
      assert.ok(names.some((n) => n.startsWith('ci-security:shell-injection:')), 'must catch format(..., github.event.pull_request.title)');
      assert.ok(names.some((n) => n.startsWith('ci-security:secret-echo:')), 'must catch echo $API_SECRET_KEY | base64');

      // Control: safe env var and no continue-on-error passes clean.
      fs.rmSync(path.join(wfDir, 'bad.yml'));
      fs.writeFileSync(
        path.join(wfDir, 'good.yml'),
        [
          'name: Good',
          'on: [pull_request]',
          'permissions:',
          '  contents: read',
          'jobs:',
          '  gate:',
          '    runs-on: ubuntu-latest',
          '    steps:',
          '      - name: Run gate',
          '        env:',
          '          PR_TITLE: ${{ github.event.pull_request.title }}',
          '        run: |',
          '          echo "$PR_TITLE"',
          '          npx gatetest --suite quick',
        ].join('\n'),
      );
      const resGood = new TestResult('ciSecurity');
      await mod.run(resGood, { projectRoot: dir });
      const badGood = resGood.checks.filter((c) => !c.passed && /soft-fail-gate|shell-injection|secret-echo/.test(c.name));
      assert.equal(badGood.length, 0, 'control: clean workflow must not trigger');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fake-fix-detector catches block-comment /* @ts-ignore */ directives while ignoring JSDoc prose (control pair)', () => {
    const mod = new FakeFixDetectorModule();
    const diff = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,2 +1,5 @@',
      ' export const a = 1;',
      '+/* @ts-ignore */',
      '+export const b: number = "oops";',
      '+ * JSDoc mentioning @ts-ignore in prose',
    ].join('\n');
    const findings = mod._runPatternEngine(diff);
    const tsHits = findings.filter((f) => f.ruleId === 'ts-ignore-added');
    assert.equal(tsHits.length, 1, 'must catch /* @ts-ignore */ once and ignore JSDoc prose');
  });
});

describe('P2-6 & P2-7: HTML reporter XSS escaping and JUnit reporter accuracy', () => {
  it('HtmlReporter escapes HTML metacharacters in module, file, name, and suggestion', () => {
    const rep = new HtmlReporter({ on() {} }, { projectRoot: ROOT });
    const html = rep._generateHtml({
      passed: false,
      timestamp: '2026-11-26T00:00:00Z',
      duration: 10,
      checks: { failed: 1, passed: 0, total: 1 },
      modules: { passed: 0, total: 1 },
      results: [{
        module: '<script>alert(1)</script>',
        status: 'failed',
        passedChecks: 0,
        totalChecks: 1,
        failedChecks: 1,
        duration: 5,
        checks: [{
          passed: false,
          severity: 'error',
          name: '<img src=x onerror=alert(2)>',
          file: 'src/<svg onload=alert(3)>.js',
          line: 1,
          suggestion: 'use <b>safe</b>',
        }],
      }],
    }, []);
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(!html.includes('<img src=x onerror=alert(2)>'));
    assert.ok(!html.includes('<svg onload=alert(3)>'));
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
    assert.ok(html.includes('&lt;img src=x onerror=alert(2)&gt;'));
  });

  it('JunitReporter omits suppressed findings, keeps info out of <failure>, and emits <error> for crashed notCheckedModules', () => {
    const rep = new JunitReporter({ on() {} }, { projectRoot: ROOT });
    const xml = rep._buildXml({
      timestamp: '2026-11-26T00:00:00Z',
      duration: 100,
      checks: { total: 3, errors: 1, warnings: 0 },
      results: [{
        module: 'security',
        duration: 50,
        errors: 1,
        checks: [
          { name: 'real-err', passed: false, severity: 'error', message: 'bad' },
          { name: 'info-note', passed: false, severity: 'info', message: 'note' },
          { name: 'muted-err', passed: false, severity: 'error', suppressReason: 'gatetestignore', message: 'ignored' },
        ],
      }],
      notCheckedModules: [{ module: 'sast', error: 'worker crashed' }],
    });
    assert.equal((xml.match(/<failure /g) || []).length, 1, 'only unsuppressed error emits <failure>');
    assert.match(xml, /<system-out>note<\/system-out>/);
    assert.match(xml, /<error message="worker crashed" type="not_checked"\/>/);
  });
});
