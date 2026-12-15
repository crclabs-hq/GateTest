'use strict';

// GT-D.13: Security hardening control-pair tests for Bitbucket Pipe,
// Azure DevOps Extension task, and Azure DevOps VSO logging reporter.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const {
  escapeVsoMessage,
  formatAzureDevOpsArtifactUpload,
  formatAzureDevOpsLoggingCommands,
} = require('../src/reporters/azure-devops-reporter');
const {
  validateApiBaseUrl,
  validateConfig,
  publishBitbucketCodeInsights,
  runBitbucketPipe,
} = require('../packages/bitbucket-pipe/pipe/run');
const {
  validateTaskConfig,
  runAzureDevOpsTask,
} = require('../packages/azure-devops-extension/task/run');

const ROOT = path.resolve(__dirname, '..');
const BB_RUN = path.join(ROOT, 'packages', 'bitbucket-pipe', 'pipe', 'run.js');
const ADO_RUN = path.join(ROOT, 'packages', 'azure-devops-extension', 'task', 'run.js');

function seedCleanDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'sec-demo', version: '1.0.0', private: true }));
  fs.writeFileSync(
    path.join(dir, 'eslint.config.js'),
    "module.exports = [{ languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs' }, rules: { 'no-unused-vars': 'error' } }];\n",
  );
  fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = (x) => Number(x) + 1;\n');
}

describe('[GT-D.13 Security] Bitbucket Pipe SSRF, cleartext token, query/fragment, and redirect controls', () => {
  it('CONTROL PAIR: blocks remote HTTP, private/metadata/unspecified/IPv4-mapped IPs, query/fragment, and HTTP Bearer tokens', () => {
    const blockedCases = [
      ['http://api.bitbucket.org', false],
      ['http://evil.example.test:8080', false],
      ['https://169.254.169.254', false],
      ['http://169.254.169.254', false],
      ['https://10.0.0.1', false],
      ['https://172.16.0.5', false],
      ['https://192.168.1.10', false],
      ['https://100.64.0.1', false],
      ['https://0.0.0.0', false],
      ['https://[::]', false],
      ['https://[fe80::1]', false],
      ['https://[fc00::1]', false],
      ['https://[fd12:3456::1]', false],
      ['https://[::ffff:169.254.169.254]', false],
      ['http://[::ffff:127.0.0.1]', false],
      ['https://api.bitbucket.org?foo=bar', false],
      ['https://api.bitbucket.org#section', false],
      ['http://host.docker.internal:29418', true],
      ['http://127.0.0.1:8080', true],
      ['http://localhost:8080', true],
      ['http://[::1]:8080', true],
    ];
    for (const [url, hasToken] of blockedCases) {
      assert.throws(() => validateApiBaseUrl(url, hasToken), `expected rejection for ${url} (token=${hasToken})`);
    }

    // Negative controls: allowed proxy, loopback without token, and HTTPS with token.
    assert.equal(validateApiBaseUrl('http://host.docker.internal:29418', false), 'http://host.docker.internal:29418');
    assert.equal(validateApiBaseUrl('http://127.0.0.1:29418', false), 'http://127.0.0.1:29418');
    assert.equal(validateApiBaseUrl('http://localhost:29418', false), 'http://localhost:29418');
    assert.equal(validateApiBaseUrl('http://[::1]:29418', false), 'http://[::1]:29418');
    assert.equal(validateApiBaseUrl('https://api.bitbucket.org', true), 'https://api.bitbucket.org');
  });

  it('CONTROL PAIR: publishBitbucketCodeInsights enforces redirect:error on both PUT and POST and rejects HTTP 302', async () => {
    const seen = [];
    const okPayload = {
      report: { external_id: 'gatetest-gate', result: 'FAILED' },
      annotations: [{ external_id: 'a-1', path: 'src/a.js', line: 1, summary: 'issue' }],
    };
    const cfg = {
      apiBaseUrl: 'https://api.bitbucket.org',
      repoFullName: 'acme-org/app',
      commit: 'abcdef1234567890',
      reportId: 'gatetest-gate',
      accessToken: 'tok-secret',
    };
    await publishBitbucketCodeInsights(okPayload, cfg, async (url, init) => {
      seen.push({ url, method: init.method, redirect: init.redirect });
      return { ok: true, status: 200 };
    });
    assert.equal(seen.length, 2);
    assert.equal(seen[0].method, 'PUT');
    assert.equal(seen[0].redirect, 'error');
    assert.equal(seen[1].method, 'POST');
    assert.equal(seen[1].redirect, 'error');

    // Real HTTP 302 redirect server must fail closed under redirect:'error'.
    const server = http.createServer((_req, res) => {
      res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address();
      await assert.rejects(
        () => publishBitbucketCodeInsights(okPayload, { ...cfg, apiBaseUrl: `http://127.0.0.1:${port}`, accessToken: '' }),
      );
    } finally {
      await new Promise((done) => server.close(() => done()));
    }
  });
});

describe('[GT-D.13 Security] Path traversal (. / ..) and leading-hyphen CLI flag injection controls', () => {
  let tmp;
  beforeEach(() => {
    tmp = makeTempDir('gt-d13-sec-');
    seedCleanDir(tmp);
  });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('CONTROL PAIR: rejects . and .. path traversal in workspace, repoSlug, reportId, and sarifArtifactName', () => {
    for (const badRepo of ['../repo', 'org/..', './repo', 'org/.', 'org/a..b', '..']) {
      assert.throws(
        () => validateConfig({ TARGET_PATH: tmp, BITBUCKET_REPO_FULL_NAME: badRepo }, tmp),
        `expected rejection for BITBUCKET_REPO_FULL_NAME=${badRepo}`,
      );
    }
    for (const badReportId of ['..', '.', 'gate..id', '.hidden']) {
      assert.throws(
        () => validateConfig({ TARGET_PATH: tmp, REPORT_ID: badReportId }, tmp),
        `expected rejection for REPORT_ID=${badReportId}`,
      );
    }
    for (const badArtifact of ['..', '.', 'logs..evil', '.dots']) {
      assert.throws(
        () => validateTaskConfig({ INPUT_TARGETPATH: tmp, INPUT_SARIFARTIFACTNAME: badArtifact }, tmp),
        `expected rejection for sarifArtifactName=${badArtifact}`,
      );
    }

    // Negative controls: safe identifiers pass validation.
    const okBb = validateConfig({ TARGET_PATH: tmp, BITBUCKET_REPO_FULL_NAME: 'acme.org/my-repo_1', REPORT_ID: 'gatetest-gate.v1' }, tmp);
    assert.equal(okBb.repoFullName, 'acme.org/my-repo_1');
    const okAdo = validateTaskConfig({ INPUT_TARGETPATH: tmp, INPUT_SARIFARTIFACTNAME: 'CodeAnalysisLogs' }, tmp);
    assert.equal(okAdo.sarifArtifactName, 'CodeAnalysisLogs');
  });

  it('CONTROL PAIR: blocks leading-hyphen CLI flag injection in SUITE and MODULES on both entrypoints (exit 2, NOT CHECKED)', () => {
    const bbBadEnvs = [
      { TARGET_PATH: tmp, SUITE: '--report-only' },
      { TARGET_PATH: tmp, SUITE: '-h' },
      { TARGET_PATH: tmp, MODULES: '--no-enforce-standing' },
      { TARGET_PATH: tmp, MODULES: 'syntax,--fix' },
    ];
    for (const extra of bbBadEnvs) {
      const proc = spawnSync(process.execPath, [BB_RUN], {
        encoding: 'utf8',
        env: { ...process.env, ...extra, GATETEST_NO_TELEMETRY: '1' },
      });
      assert.equal(proc.status, 2, `expected exit 2 for Bitbucket env ${JSON.stringify(extra)}`);
      assert.match(proc.stderr, /NOT CHECKED/);
    }

    const adoBadEnvs = [
      { INPUT_TARGETPATH: tmp, INPUT_SUITE: '--report-only' },
      { INPUT_TARGETPATH: tmp, INPUT_MODULES: '--fix' },
      { INPUT_TARGETPATH: tmp, INPUT_MODULES: 'syntax,--no-enforce-standing' },
    ];
    for (const extra of adoBadEnvs) {
      const proc = spawnSync(process.execPath, [ADO_RUN], {
        encoding: 'utf8',
        env: { ...process.env, ...extra, GATETEST_NO_TELEMETRY: '1' },
      });
      assert.equal(proc.status, 2, `expected exit 2 for ADO env ${JSON.stringify(extra)}`);
      assert.match(proc.stdout, /##vso\[task\.complete result=Failed;\]GateTest NOT CHECKED:/);
    }

    // Negative controls: valid suite and module lists pass validation.
    assert.equal(validateConfig({ TARGET_PATH: tmp, SUITE: 'quick' }, tmp).suite, 'quick');
    assert.deepEqual(validateConfig({ TARGET_PATH: tmp, MODULES: 'security,syntax' }, tmp).modules, ['security', 'syntax']);
    assert.deepEqual(validateTaskConfig({ INPUT_TARGETPATH: tmp, INPUT_MODULES: 'security,syntax' }, tmp).modules, ['security', 'syntax']);
  });
});

describe('[GT-D.13 Security] Multi-line PEM redaction, blocking-first VSO sort, and I/O fail-closed polish', () => {
  let tmp;
  beforeEach(() => {
    tmp = makeTempDir('gt-d13-vso-');
    seedCleanDir(tmp);
  });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('CONTROL PAIR: redacts full multi-line PEM private key body while preserving non-secret lines and VSO escaping', () => {
    const pemStart = ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join('');
    const pemEnd = ['-----END ', 'RSA PRIVATE KEY-----'].join('');
    const secretBodyA = 'FAKE_PLACEHOLDER_KEY_BODY_LINE_ONE_00000000';
    const secretBodyB = 'FAKE_PLACEHOLDER_KEY_BODY_LINE_TWO_11111111';
    const input = `prefix\n${pemStart}\n${secretBodyA}\n${secretBodyB}\n${pemEnd}\nsuffix 100%]`;

    const escaped = escapeVsoMessage(input);
    assert.ok(!escaped.includes(secretBodyA), 'PEM body line 1 must be redacted');
    assert.ok(!escaped.includes(secretBodyB), 'PEM body line 2 must be redacted');
    assert.ok(!escaped.includes(pemStart), 'PEM header must be redacted');
    assert.ok(!escaped.includes(pemEnd), 'PEM footer must be redacted');
    assert.ok(escaped.includes('[REDACTED:pem_private_key%5D'));
    assert.ok(escaped.includes('prefix%0A'));
    assert.ok(escaped.includes('%0Asuffix 100%AZP25%5D'));

    // Artifact upload path uses VSO data escaping without redactSecrets mangling valid folder names.
    const upload = formatAzureDevOpsArtifactUpload({
      artifactName: 'CodeAnalysisLogs',
      containerFolder: 'gatetest',
      filePath: '/tmp/token=v1/report 100%].sarif',
    });
    assert.ok(upload.endsWith(']/tmp/token=v1/report 100%AZP25%5D.sarif'));
    assert.ok(!upload.includes('[REDACTED'));
  });

  it('CONTROL PAIR: sorts blocking CRITICAL/HIGH findings before >200 warnings so blocking errors are never truncated', () => {
    const warnings = Array.from({ length: 220 }, (_, i) => ({
      ruleId: `style:warn-${String(i).padStart(3, '0')}`,
      severity: 'low',
      blocking: false,
      file: `src/w${i}.js`,
      line: i + 1,
      message: `Advisory warning ${i}`,
    }));
    const findings = [
      ...warnings,
      null,
      { ruleId: 'sec:high-block', severity: 'high', blocking: true, file: 'src/b.js', line: 12, message: 'High blocking issue' },
      { ruleId: 'sec:crit-block', severity: 'critical', blocking: true, file: 'src/a.js', line: 4, message: 'Critical blocking issue' },
    ];
    const formatted = formatAzureDevOpsLoggingCommands({
      gateStatus: 'BLOCKED',
      blockingCount: 2,
      warningCount: 220,
      notCheckedCount: 0,
      unparsedFiles: 0,
      findings,
    }, { maxIssues: 200 });

    assert.equal(formatted.exitCode, 1);
    assert.equal(formatted.result, 'Failed');
    assert.equal(formatted.truncatedIssues, 22);
    assert.match(formatted.commands[0], /type=error;sourcepath=src\/a\.js;linenumber=4;code=sec:crit-block;/);
    assert.match(formatted.commands[1], /type=error;sourcepath=src\/b\.js;linenumber=12;code=sec:high-block;/);
    assert.ok(formatted.commands[formatted.commands.length - 1].startsWith('##vso[task.complete result=Failed;]'));
  });

  it('FAIL-CLOSED POLISH: rejects NUL in stagingBase and fails closed on unwritable report/prStatus output paths', async () => {
    assert.throws(
      () => validateTaskConfig({ INPUT_TARGETPATH: tmp, BUILD_ARTIFACTSTAGINGDIRECTORY: '/tmp/bad\0dir' }, tmp),
      /NUL byte/,
    );

    // Pointing output path to an existing directory triggers EISDIR -> fail closed exit 2.
    const existingDir = path.join(tmp, 'is-a-directory');
    fs.mkdirSync(existingDir, { recursive: true });

    const bbErr = [];
    const bbOut = [];
    const bbRes = await runBitbucketPipe({
      cwd: tmp,
      env: { TARGET_PATH: tmp, SUITE: 'quick', REPORT_OUTPUT_PATH: existingDir, GATETEST_NO_TELEMETRY: '1' },
      stdout: { write: (s) => bbOut.push(s) },
      stderr: { write: (s) => bbErr.push(s) },
    });
    assert.equal(bbRes.exitCode, 2);
    assert.equal(bbRes.gateStatus, 'NOT CHECKED');
    assert.match(bbErr.join(''), /NOT CHECKED/);

    const adoErr = [];
    const adoOut = [];
    const adoRes = runAzureDevOpsTask({
      cwd: tmp,
      env: { INPUT_TARGETPATH: tmp, INPUT_SUITE: 'quick', ADO_PR_STATUS_PATH: existingDir, GATETEST_NO_TELEMETRY: '1' },
      stdout: { write: (s) => adoOut.push(s) },
      stderr: { write: (s) => adoErr.push(s) },
    });
    assert.equal(adoRes.exitCode, 2);
    assert.equal(adoRes.gateStatus, 'NOT CHECKED');
    assert.match(adoOut.join(''), /##vso\[task\.complete result=Failed;\]GateTest NOT CHECKED:/);
  });
});
