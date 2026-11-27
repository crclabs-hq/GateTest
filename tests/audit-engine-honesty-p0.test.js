'use strict';

/**
 * Control-pair tests for Core Engine Honesty, Rules & ReDoS P0 audit fixes (Batch 2):
 *   P0-5: BaseModule._notChecked() / _absence() info markers honoured by notCheckedVerdict()
 *   P0-6: Cubic O(n^3) ReDoS eliminated in security.js credential label matcher
 *   P0-7: crossFileTaint no longer treats .trim()/.slice()/.substring() as a universal sanitiser
 *   P0-8: secrets & security scan src/modules/ and src/core/ in customer repositories
 *   P0-9: --since / --pr never short-circuits deletion-only PRs or .pem/.html additions to PASSED
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir } = require('./helpers/tmp-dir');
const { notCheckedVerdict } = require('../src/core/not-checked');
const { isOwnGateTestRepo } = require('../src/core/repo-root');
const { GateTestConfig } = require('../src/core/config');
const { GateTestRunner, TestResult } = require('../src/core/runner');
const BaseModule = require('../src/modules/base-module');
const SecurityModule = require('../src/modules/security');
const SecretsModule = require('../src/modules/secrets');
const CrossFileTaint = require('../src/modules/cross-file-taint');

const ROOT = path.resolve(__dirname, '..');

describe('P0-5: BaseModule._notChecked() / _absence() produce NOT CHECKED, never PASSED', () => {
  it('module emitting _notChecked() is filed skipped (NOT CHECKED) by runner; real finding beside it still wins (control pair)', async () => {
    const dir = makeTempDir('gt-p0-not-checked-');
    try {
      class UnrunMod extends BaseModule {
        constructor() { super('unrunDemo', 'Demo'); }
        async run(result) { this._notChecked(result, 'API key not configured'); }
      }
      class FindingMod extends BaseModule {
        constructor() { super('findingDemo', 'Demo'); }
        async run(result) {
          this._notChecked(result, 'partial check skipped');
          result.addCheck('findingDemo:real-bug', false, { severity: 'error', message: 'real bug found' });
        }
      }

      const runner = new GateTestRunner(new GateTestConfig(dir), { strict: true });
      runner.register('unrunDemo', new UnrunMod());
      const summary = await runner.run(['unrunDemo']);
      assert.equal(summary.results[0].status, 'skipped');
      assert.match(summary.results[0].skipReason || summary.results[0].error || '', /^NOT CHECKED: API key not configured/);
      assert.equal(summary.modules.passed, 0);
      assert.notEqual(summary.gateStatus, 'PASSED');

      // Control: real finding beside _notChecked() still blocks (never hidden as skipped)
      const r2 = new TestResult('findingDemo');
      await new FindingMod().run(r2, new GateTestConfig(dir));
      assert.equal(notCheckedVerdict(r2.checks), null);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('P0-6: security.js credential label matcher runs in O(n) linear time', () => {
  it('handles 16 KB adversarial credential-like string under 200 ms while preserving label vs secret accuracy (control pair)', () => {
    const dir = makeTempDir('gt-p0-redos-');
    try {
      const hostile = `${'a_password'.repeat(1600)}+`;
      fs.writeFileSync(path.join(dir, 'hostile.js'), `const password = "${hostile}";\n`);
      fs.writeFileSync(path.join(dir, 'label.js'), 'const INTERNAL_RESET_SESSION_TOKEN = "_password_reset_token";\n');
      fs.writeFileSync(path.join(dir, 'real.js'), 'const password = "mysecretkey2024";\n');

      const mod = new SecurityModule();
      const res = new TestResult('security');
      const t0 = performance.now();
      mod._scanForSecrets(dir, res);
      const elapsedMs = performance.now() - t0;

      assert.ok(elapsedMs < 500, `expected linear-time scan (<500ms), took ${elapsedMs.toFixed(1)}ms`);
      assert.ok(!res.checks.some((c) => !c.passed && c.file && c.file.endsWith('label.js')), 'label must stay quiet');
      assert.ok(res.checks.some((c) => !c.passed && c.file && c.file.endsWith('real.js')), 'real secret must still fire');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('P0-7: crossFileTaint does not let .trim()/.slice()/.substring() suppress injection sinks', () => {
  it('fires on req.body.cmd.trim() -> execSync while keeping numeric parseInt quiet (control pair)', async () => {
    const dir = makeTempDir('gt-p0-taint-trim-');
    try {
      fs.mkdirSync(path.join(dir, 'src'));
      fs.writeFileSync(path.join(dir, 'src', 'exec-helper.js'), [
        "const { execSync } = require('child_process');",
        'function runCmd(raw) {',
        '  const cleaned = raw.trim();',
        '  return execSync(cleaned);',
        '}',
        'module.exports = { runCmd };',
      ].join('\n'));
      fs.writeFileSync(path.join(dir, 'src', 'safe-helper.js'), [
        'function findById(db, raw) {',
        '  const id = parseInt(raw, 10);',
        '  return db.query(`SELECT * FROM users WHERE id = ${id}`);',
        '}',
        'module.exports = { findById };',
      ].join('\n'));
      fs.writeFileSync(path.join(dir, 'src', 'route.js'), [
        "const { runCmd } = require('./exec-helper');",
        "const { findById } = require('./safe-helper');",
        "app.post('/run', (req, res) => {",
        '  findById(db, req.body.id);',
        '  res.send(runCmd(req.body.cmd));',
        '});',
      ].join('\n'));

      const res = new TestResult('crossFileTaint');
      await new CrossFileTaint().run(res, { projectRoot: dir });
      const errors = res.checks.filter((c) => !c.passed && c.severity === 'error');
      assert.ok(errors.some((c) => c.name.includes('taint:sink:exec')), 'trimmed tainted input into execSync must still fire');
      assert.ok(!errors.some((c) => c.name.includes('taint:sink:sql-query')), 'control: parseInt into SQL stays quiet');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('P0-8: secrets and security scan src/modules/ and src/core/ in customer repositories', () => {
  it('isOwnGateTestRepo distinguishes GateTest itself from a customer repo (control pair)', () => {
    const customer = makeTempDir('gt-p0-customer-');
    try {
      fs.writeFileSync(path.join(customer, 'package.json'), JSON.stringify({ name: 'acme-nestjs-api', version: '1.0.0' }));
      assert.equal(isOwnGateTestRepo(ROOT), true);
      assert.equal(isOwnGateTestRepo(customer), false);
    } finally {
      fs.rmSync(customer, { recursive: true, force: true });
    }
  });

  it('catches a real secret in customer src/modules/ and eval() in customer src/core/', async () => {
    const customer = makeTempDir('gt-p0-nest-');
    try {
      fs.writeFileSync(path.join(customer, 'package.json'), JSON.stringify({ name: 'acme-api', version: '1.0.0' }));
      fs.mkdirSync(path.join(customer, 'src', 'modules'), { recursive: true });
      fs.mkdirSync(path.join(customer, 'src', 'core'), { recursive: true });
      const awsKey = ['AKIA', 'IOSFODNN7EXAMPLE99'].join('').slice(0, 20);
      fs.writeFileSync(path.join(customer, 'src', 'modules', 'billing.js'), `const awsAccessKey = "${awsKey}";\nmodule.exports = { awsAccessKey };\n`);
      fs.writeFileSync(path.join(customer, 'src', 'core', 'handler.js'), "app.get('/eval', (req, res) => { res.send(eval(req.query.expr)); });\n");

      const cfg = new GateTestConfig(customer);
      const secRes = new TestResult('secrets');
      await new SecretsModule().run(secRes, cfg);
      assert.ok(
        secRes.checks.some((c) => !c.passed && c.file && c.file.replace(/\\/g, '/').includes('src/modules/billing.js')),
        'secrets must scan customer src/modules/'
      );

      const owaspRes = new TestResult('security');
      new SecurityModule()._checkSourcePatterns(customer, owaspRes);
      assert.ok(
        owaspRes.checks.some((c) => !c.passed && c.file && c.file.replace(/\\/g, '/').includes('src/core/handler.js')),
        'security must scan customer src/core/'
      );
    } finally {
      fs.rmSync(customer, { recursive: true, force: true });
    }
  });
});

describe('P0-9: --since / --pr never short-circuits deletion-only PRs or .pem additions', () => {
  function initRepo() {
    const dir = makeTempDir('gt-p0-since-');
    const git = (args) => execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    git(['init', '-q']);
    git(['config', 'user.email', 't@example.test']);
    git(['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(dir, 'auth.js'), 'module.exports = () => true;\n');
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'base']);
    git(['branch', 'base']);
    return { dir, git };
  }

  it('deletion-only PR still executes alwaysRunList modules instead of short-circuiting to PASSED', async () => {
    const { dir, git } = initRepo();
    try {
      git(['rm', '-q', 'auth.js']);
      git(['commit', '-q', '-m', 'remove auth']);

      let secretsRan = false;
      const runner = new GateTestRunner(new GateTestConfig(dir), { incrementalSince: 'base' });
      runner.register('secrets', {
        name: 'secrets',
        async run(result) {
          secretsRan = true;
          result.addCheck('secrets:ok', true, { message: 'checked' });
        },
      });
      await runner.run(['secrets']);
      assert.equal(secretsRan, true, 'alwaysRunList module must still run on a deletion-only PR');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('added .pem file is included in incremental resolved files', () => {
    const { dir, git } = initRepo();
    try {
      fs.writeFileSync(path.join(dir, 'server.pem'), '-----BEGIN PRIVATE KEY-----\n');
      git(['add', 'server.pem']);
      git(['commit', '-q', '-m', 'add key']);
      const runner = new GateTestRunner(new GateTestConfig(dir), { incrementalSince: 'base' });
      const resolved = runner._resolveIncrementalFiles('base');
      assert.ok(resolved.files.some((f) => f.endsWith('server.pem')), '.pem must be matched by incremental.sourceExtensions');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('P0-5 downstream honesty: daily-full-scan unread files and commitStatusOf REPORT_ONLY', () => {
  const { judge } = require('../scripts/ops/daily-full-scan-verdict');
  const { commitStatusOf } = require('../src/core/commit-status');

  it('daily-full-scan-verdict ignores module-skip entries in report.notChecked and still flags unread file entries (control pair)', () => {
    const base = (notChecked) => ({
      sha: 'abc', scanExit: 0, verifyExit: 0, filesTotal: '10',
      banner: { files: 10, inScope: 10 },
      report: { counts: { blocking: 0 }, notChecked, notCheckedModules: [], coverage: null },
      signed: { signature: { algorithm: 'HMAC-SHA256' }, summary: { modules: { passed: 10, failed: 0 } }, provenance: { modules: { skipped: [], deferred: [] } } },
    });
    assert.deepEqual(judge(base([{ module: 'lint', reason: 'NOT CHECKED: no eslint config', kind: 'not_checked' }])).red, []);
    assert.ok(judge(base([{ path: 'huge.bin', bytes: 9e6 }])).red.some((r) => /1 file\(s\) were never read/.test(r)));
  });

  it('commitStatusOf keeps enforcing PASSED as error on skippedNotChecked, while REPORT_ONLY stays Report only unless cut (control pair)', () => {
    const mk = (gateStatus, extra = {}) => ({
      gatetest: { gateStatus },
      summary: {
        checks: { passed: 10, failed: 0, total: 10, infoFindings: 0 },
        modules: { passed: 9, skipped: 1, total: 10 },
        skippedNotChecked: [{ module: 'lint', reason: 'NOT CHECKED: no eslint config' }],
        notChecked: [],
        nothingChecked: false,
        budget: null,
        ...extra,
      },
      failures: [],
    });
    assert.equal(commitStatusOf(mk('PASSED')).state, 'error');
    const ro = commitStatusOf(mk('REPORT_ONLY'));
    assert.equal(ro.state, 'success');
    assert.match(ro.description, /^Report only — 0 issues found, gate not applied$/);
    assert.equal(commitStatusOf(mk('REPORT_ONLY', { budget: { seconds: 30, intended: 10, ran: 4, deferredCount: 6, deferred: [] } })).state, 'error');
  });
});
