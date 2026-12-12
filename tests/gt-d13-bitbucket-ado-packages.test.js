'use strict';

// GT-D.13: Bitbucket Pipe & Azure DevOps Extension package validation and
// control-pair execution tests.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const yaml = require('js-yaml');
const { makeTempDir } = require('./helpers/tmp-dir');
const { FORBIDDEN: VENDOR_FORBIDDEN } = require('./helpers/vendor-names');
const { retiredTokens, findRetiredHits } = require('../scripts/ops/doc-truth');
const DockerfileModule = require('../src/modules/dockerfile');
const {
  escapeVsoProperty,
  escapeVsoMessage,
  formatAzureDevOpsLogIssue,
  formatAzureDevOpsLoggingCommands,
} = require('../src/reporters/azure-devops-reporter');
const { runBitbucketPipe, sanitizeAnnotationPath } = require('../packages/bitbucket-pipe/pipe/run');

const ROOT = path.resolve(__dirname, '..');
const BB_DIR = path.join(ROOT, 'packages', 'bitbucket-pipe');
const ADO_DIR = path.join(ROOT, 'packages', 'azure-devops-extension');
const BB_RUN = path.join(BB_DIR, 'pipe', 'run.js');
const ADO_RUN = path.join(ADO_DIR, 'task', 'run.js');

const FORBIDDEN_OSS_RE = /\b(?:MIT|Apache-2\.0|AGPL|GPL|LGPL|BSL|BUSL|open[- ]source|free and open)\b/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function writeFixture(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8');
  return full;
}

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

function seedCleanFixture(dir) {
  writeFixture(dir, 'package.json', { name: 'clean-demo', version: '1.0.0', private: true });
  writeFixture(
    dir,
    'eslint.config.js',
    "module.exports = [{ languageOptions: { ecmaVersion: 2022, sourceType: 'commonjs' }, rules: { 'no-unused-vars': 'error' } }];\n",
  );
  writeFixture(dir, 'index.js', 'module.exports = function add(a, b) { return Number(a) + Number(b); };\n');
}

function seedVulnerableFixture(dir) {
  seedCleanFixture(dir);
  writeFixture(dir, 'vuln.js', [
    "const https = require('https');",
    'function fetchInsecure(url) {',
    '  return https.get(url, { rejectUnauthorized: false });',
    '}',
    'function buildQuery(db, req) {',
    "  return db.query('SELECT * FROM users WHERE id = ' + req.query.id);",
    '}',
    'module.exports = { fetchInsecure, buildQuery };',
    '',
  ].join('\n'));
}

function runNodeAsync(scriptPath, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function startMockCodeInsightsServer() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      let parsed = null;
      try { parsed = body ? JSON.parse(body) : null; } catch (_err) { parsed = body; }
      requests.push({ method: req.method, url: req.url, headers: req.headers, body: parsed });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

describe('[GT-D.13] Manifest, Dockerfile, proprietary license & security hardening validation', () => {
  it('validates packages/bitbucket-pipe/pipe.yml schema and pinned image tag', () => {
    const raw = fs.readFileSync(path.join(BB_DIR, 'pipe.yml'), 'utf8');
    const pipe = yaml.load(raw);
    assert.equal(typeof pipe.name, 'string');
    assert.ok(pipe.name.includes('GateTest'));
    assert.equal(typeof pipe.image, 'string');
    assert.ok(!/:latest\b/i.test(pipe.image), 'pipe.yml image must not use floating :latest tag');
    assert.match(pipe.image, /:\d+\.\d+\.\d+$/, 'pipe.yml image must be pinned to a semver tag');
    assert.equal(typeof pipe.description, 'string');
    assert.equal(typeof pipe.repository, 'string');
    assert.ok(pipe.maintainer && typeof pipe.maintainer.name === 'string');
    assert.ok(Array.isArray(pipe.variables) && pipe.variables.length >= 7);
    const varNames = new Set(pipe.variables.map((v) => v.name));
    for (const required of [
      'TARGET_PATH', 'SUITE', 'FAIL_ON_BLOCK', 'BITBUCKET_COMMIT',
      'BITBUCKET_REPO_FULL_NAME', 'API_BASE_URL', 'REPORT_ID',
    ]) {
      assert.ok(varNames.has(required), `pipe.yml missing variable ${required}`);
    }
  });

  it('validates packages/bitbucket-pipe/Dockerfile hardening and passes GateTest DockerfileModule', async () => {
    const dockerfilePath = path.join(BB_DIR, 'Dockerfile');
    const raw = fs.readFileSync(dockerfilePath, 'utf8');
    const fromLines = raw.split(/\r?\n/).filter((l) => /^\s*FROM\s+/i.test(l));
    assert.ok(fromLines.length >= 2, 'expected multi-stage Dockerfile');
    for (const line of fromLines) {
      assert.match(line, /^FROM\s+node:22\.\d+\.\d+-alpine@sha256:[0-9a-f]{64}/, `unpinned base image: ${line}`);
      assert.ok(!/:latest\b/i.test(line), `floating :latest tag forbidden: ${line}`);
    }
    assert.match(raw, /^\s*USER\s+10001:10001\s*$/m, 'Dockerfile must run as non-root USER');
    assert.doesNotMatch(raw, /\b(curl|wget)\b[^|\n]*\|\s*(sh|bash)\b/i, 'no curl-pipe-shell allowed');
    assert.match(raw, /pipe\/run\.js/, 'Dockerfile must invoke pipe/run.js');

    // Run GateTest's own DockerfileModule against a temp dir containing this Dockerfile.
    const tmp = makeTempDir('gt-d13-df-');
    try {
      writeFixture(tmp, 'Dockerfile', raw);
      const collector = {
        checks: [],
        addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); },
      };
      await new DockerfileModule().run(collector, { projectRoot: tmp });
      const failures = collector.checks.filter((c) => !c.passed && c.severity === 'error');
      assert.deepEqual(failures, [], `Dockerfile failed GateTest dockerfile module: ${JSON.stringify(failures)}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('validates packages/azure-devops-extension/vss-extension.json and task/task.json schemas', () => {
    const ext = JSON.parse(fs.readFileSync(path.join(ADO_DIR, 'vss-extension.json'), 'utf8'));
    assert.equal(ext.manifestVersion, 1);
    assert.equal(typeof ext.id, 'string');
    assert.equal(typeof ext.publisher, 'string');
    assert.match(ext.version, /^\d+\.\d+\.\d+$/);
    assert.equal(typeof ext.name, 'string');
    assert.equal(ext.public, false);
    assert.ok(Array.isArray(ext.targets) && ext.targets.length >= 1);
    assert.ok(Array.isArray(ext.contributions) && ext.contributions.some((c) => c.type === 'ms.vss-distributed-task.task'));
    assert.ok(Array.isArray(ext.files) && ext.files.some((f) => f.path === 'task'));
    assert.ok(ext.content && ext.content.license && typeof ext.content.license.path === 'string');
    assert.ok(fs.existsSync(path.join(ADO_DIR, ext.content.license.path)), 'extension license file must exist');
    assert.ok(fs.existsSync(path.join(ADO_DIR, ext.content.details.path)), 'extension README must exist');

    const task = JSON.parse(fs.readFileSync(path.join(ADO_DIR, 'task', 'task.json'), 'utf8'));
    assert.match(task.id, UUID_RE, 'task.json id must be a deterministic UUID');
    assert.equal(typeof task.name, 'string');
    assert.equal(typeof task.friendlyName, 'string');
    assert.equal(task.execution && task.execution.Node20_1 && task.execution.Node20_1.target, 'run.js');
    const inputNames = new Set((task.inputs || []).map((i) => i.name));
    for (const required of ['targetPath', 'suite', 'failOnBlocking', 'publishSarif']) {
      assert.ok(inputNames.has(required), `task.json missing input ${required}`);
    }
  });

  it('enforces zero shell-injection primitives in pipe/run.js and task/run.js', () => {
    for (const scriptPath of [BB_RUN, ADO_RUN]) {
      const src = fs.readFileSync(scriptPath, 'utf8');
      assert.match(src, /\bexecFileSync\b/, `${scriptPath} must use execFileSync`);
      assert.match(src, /shell:\s*false/, `${scriptPath} must pass shell: false`);
      assert.doesNotMatch(src, /\bexecSync\s*\(/, `${scriptPath} must never call execSync`);
      assert.doesNotMatch(src, /shell:\s*true/, `${scriptPath} must never pass shell: true`);
      assert.doesNotMatch(src, /\bsh\s+-c\b/, `${scriptPath} must never invoke sh -c`);
    }
  });

  it('enforces 100% proprietary commercial licensing, vendor-neutral copy, and zero retired names across both packages', () => {
    const retiredCfg = JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'retired-names.json'), 'utf8'));
    const tokens = retiredTokens(retiredCfg.retired);
    const files = [...walkFiles(BB_DIR), ...walkFiles(ADO_DIR)];
    assert.ok(files.length >= 9, `expected >=9 package files, found ${files.length}`);
    for (const file of files) {
      const rel = path.relative(ROOT, file).replace(/\\/g, '/');
      const content = fs.readFileSync(file, 'utf8');
      assert.doesNotMatch(content, FORBIDDEN_OSS_RE, `${rel} contains forbidden open-source license wording`);
      assert.doesNotMatch(content, VENDOR_FORBIDDEN, `${rel} contains forbidden AI vendor/model name`);
      const retiredHits = findRetiredHits(rel, content, tokens);
      assert.deepEqual(retiredHits, [], `${rel} contains retired name(s): ${JSON.stringify(retiredHits)}`);
    }
  });
});

describe('[GT-D.13] Bitbucket Pipe control-pair execution tests', () => {
  let tmp;
  beforeEach(() => { tmp = makeTempDir('gt-d13-bb-'); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('CONTROL PAIR (clean): exits 0, emits PASSED Code Insights payload, and publishes PUT report to mock API', async () => {
    const projectDir = path.join(tmp, 'clean-repo');
    const outFile = path.join(tmp, 'out', 'bb-report.json');
    seedCleanFixture(projectDir);
    const mockServer = await startMockCodeInsightsServer();
    try {
      const proc = await runNodeAsync(BB_RUN, {
        ...process.env,
        TARGET_PATH: projectDir,
        SUITE: 'quick',
        FAIL_ON_BLOCK: 'true',
        REPORT_ID: 'gatetest-clean',
        REPORT_OUTPUT_PATH: outFile,
        API_BASE_URL: mockServer.baseUrl,
        BITBUCKET_COMMIT: 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678',
        BITBUCKET_REPO_FULL_NAME: 'acme-org/clean-service',
        GATETEST_NO_TELEMETRY: '1',
      });
      assert.equal(proc.status, 0, `expected exit 0, got ${proc.status}\nstdout: ${proc.stdout}\nstderr: ${proc.stderr}`);
      const payload = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      assert.equal(payload.gateStatus, 'PASSED');
      assert.equal(payload.result, 'PASSED');
      assert.equal(payload.report.result, 'PASSED');
      assert.equal(payload.report.external_id, 'gatetest-clean');
      const blockingEntry = payload.report.data.find((d) => d.title === 'Blocking Findings');
      assert.equal(blockingEntry.value, 0);
      assert.equal(payload.annotations.filter((a) => a.severity === 'CRITICAL' || a.severity === 'HIGH').length, 0);
      assert.equal(mockServer.requests[0].method, 'PUT');
      assert.equal(
        mockServer.requests[0].url,
        '/2.0/repositories/acme-org/clean-service/commit/a1b2c3d4e5f60718293a4b5c6d7e8f9012345678/reports/gatetest-clean',
      );
      assert.equal(mockServer.requests[0].body.result, 'PASSED');
      if (payload.annotations.length > 0) {
        assert.equal(mockServer.requests.length, 2);
        assert.equal(mockServer.requests[1].method, 'POST');
      } else {
        assert.equal(mockServer.requests.length, 1);
      }
    } finally {
      await mockServer.close();
    }
  });

  it('CONTROL PAIR (vulnerable): exits 1, formats FAILED Code Insights + annotations, and publishes PUT + POST', async () => {
    const projectDir = path.join(tmp, 'vuln-repo');
    const outFile = path.join(tmp, 'out', 'bb-vuln.json');
    seedVulnerableFixture(projectDir);
    const mockServer = await startMockCodeInsightsServer();
    try {
      const proc = await runNodeAsync(BB_RUN, {
        ...process.env,
        TARGET_PATH: projectDir,
        SUITE: 'quick',
        FAIL_ON_BLOCK: 'true',
        REPORT_OUTPUT_PATH: outFile,
        API_BASE_URL: mockServer.baseUrl,
        BITBUCKET_COMMIT: 'deadbeef1234567890abcdef1234567890abcdef',
        BITBUCKET_REPO_FULL_NAME: 'acme-org/vuln-service',
        GATETEST_NO_TELEMETRY: '1',
      });
      assert.equal(proc.status, 1, `expected exit 1 on blocking finding, got ${proc.status}\nstdout: ${proc.stdout}\nstderr: ${proc.stderr}`);
      const payload = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      assert.equal(payload.gateStatus, 'BLOCKED');
      assert.equal(payload.result, 'FAILED');
      assert.ok(payload.annotations.length >= 1, 'expected at least 1 Bitbucket annotation');
      assert.ok(payload.annotations.some((a) => a.path === 'vuln.js' && a.line === 3 && a.severity === 'HIGH'));
      assert.equal(mockServer.requests.length, 2);
      assert.equal(mockServer.requests[0].method, 'PUT');
      assert.equal(mockServer.requests[1].method, 'POST');
      assert.ok(Array.isArray(mockServer.requests[1].body) && mockServer.requests[1].body.length >= 1);
    } finally {
      await mockServer.close();
    }
  });

  it('HOSTILE INPUT & FAIL-CLOSED: rejects path-traversal commit SHA, sanitizes annotation paths, and fails closed on missing path or unreachable API', async () => {
    assert.equal(sanitizeAnnotationPath('./src\\evil\r\nfile\0.js'), 'src/evilfile.js');

    const projectDir = path.join(tmp, 'hostile-repo');
    seedCleanFixture(projectDir);
    const mockServer = await startMockCodeInsightsServer();
    try {
      // Path-traversal BITBUCKET_COMMIT must fail closed before any HTTP request is made.
      const badCommit = await runNodeAsync(BB_RUN, {
        ...process.env,
        TARGET_PATH: projectDir,
        SUITE: 'quick',
        API_BASE_URL: mockServer.baseUrl,
        BITBUCKET_COMMIT: '../../admin/delete',
        BITBUCKET_REPO_FULL_NAME: 'acme-org/repo',
        GATETEST_NO_TELEMETRY: '1',
      });
      assert.equal(badCommit.status, 2);
      assert.match(badCommit.stderr, /NOT CHECKED/);
      assert.equal(mockServer.requests.length, 0, 'hostile commit SHA must never trigger an HTTP request');
    } finally {
      await mockServer.close();
    }

    // Missing TARGET_PATH must fail closed (exit 2, NOT CHECKED) — never fake a pass.
    const missing = spawnSync(process.execPath, [BB_RUN], {
      encoding: 'utf8',
      env: {
        ...process.env,
        TARGET_PATH: path.join(tmp, 'does-not-exist'),
        SUITE: 'quick',
        GATETEST_NO_TELEMETRY: '1',
      },
    });
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /NOT CHECKED/);

    // Unreachable Code Insights API must fail closed (exit 2, NOT CHECKED).
    const stderrChunks = [];
    const stdoutChunks = [];
    const res = await runBitbucketPipe({
      cwd: tmp,
      env: {
        ...process.env,
        TARGET_PATH: projectDir,
        SUITE: 'quick',
        API_BASE_URL: 'http://127.0.0.1:1',
        BITBUCKET_COMMIT: 'abcdef1234567890',
        BITBUCKET_REPO_FULL_NAME: 'acme-org/repo',
        GATETEST_NO_TELEMETRY: '1',
      },
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
      stdout: { write: (s) => stdoutChunks.push(s) },
      stderr: { write: (s) => stderrChunks.push(s) },
    });
    assert.equal(res.exitCode, 2);
    assert.equal(res.gateStatus, 'NOT CHECKED');
    assert.match(stderrChunks.join(''), /NOT CHECKED/);
  });
});

describe('[GT-D.13] Azure DevOps Extension task control-pair execution tests', () => {
  let tmp;
  beforeEach(() => { tmp = makeTempDir('gt-d13-ado-'); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('CONTROL PAIR (clean + SARIF): exits 0, emits Succeeded, writes real SARIF, and emits artifact.upload', () => {
    const projectDir = path.join(tmp, 'clean-ado');
    const stagingDir = path.join(tmp, 'staging');
    const prStatusFile = path.join(tmp, 'ado-pr-status.json');
    seedCleanFixture(projectDir);

    const proc = spawnSync(process.execPath, [ADO_RUN], {
      encoding: 'utf8',
      env: {
        ...process.env,
        INPUT_TARGETPATH: projectDir,
        INPUT_SUITE: 'quick',
        INPUT_FAILONBLOCKING: 'true',
        INPUT_PUBLISHSARIF: 'true',
        INPUT_SARIFARTIFACTNAME: 'CodeAnalysisLogs',
        BUILD_ARTIFACTSTAGINGDIRECTORY: stagingDir,
        ADO_PR_STATUS_PATH: prStatusFile,
        GATETEST_NO_TELEMETRY: '1',
      },
    });
    assert.equal(proc.status, 0, `expected exit 0, got ${proc.status}\nstdout: ${proc.stdout}\nstderr: ${proc.stderr}`);
    const lines = proc.stdout.trim().split('\n');
    assert.ok(!lines.some((l) => l.startsWith('##vso[task.logissue type=error')), `unexpected error logissue: ${proc.stdout}`);
    const uploadLine = lines.find((l) => l.startsWith('##vso[artifact.upload '));
    assert.ok(uploadLine, `expected artifact.upload logging command in:\n${proc.stdout}`);
    assert.match(uploadLine, /artifactname=CodeAnalysisLogs;/);
    const sarifFile = path.join(stagingDir, 'gatetest-sarif', 'gatetest-results.sarif');
    assert.ok(fs.existsSync(sarifFile), 'expected SARIF file on disk');
    const sarif = JSON.parse(fs.readFileSync(sarifFile, 'utf8'));
    assert.equal(sarif.version, '2.1.0');
    assert.ok(lines.some((l) => l.startsWith('##vso[task.complete result=Succeeded;]')));

    const prStatus = JSON.parse(fs.readFileSync(prStatusFile, 'utf8'));
    assert.equal(prStatus.state, 'succeeded');
    assert.equal(prStatus.gateStatus, 'PASSED');
  });

  it('CONTROL PAIR (vulnerable): exits 1, emits ##vso[task.logissue type=error] and ##vso[task.complete result=Failed;]', () => {
    const projectDir = path.join(tmp, 'vuln-ado');
    seedVulnerableFixture(projectDir);

    const proc = spawnSync(process.execPath, [ADO_RUN], {
      encoding: 'utf8',
      env: {
        ...process.env,
        INPUT_TARGETPATH: projectDir,
        INPUT_SUITE: 'quick',
        INPUT_FAILONBLOCKING: 'true',
        INPUT_PUBLISHSARIF: 'false',
        GATETEST_NO_TELEMETRY: '1',
      },
    });
    assert.equal(proc.status, 1, `expected exit 1, got ${proc.status}\nstdout: ${proc.stdout}\nstderr: ${proc.stderr}`);
    const lines = proc.stdout.trim().split('\n');
    const errIssue = lines.find((l) => l.startsWith('##vso[task.logissue type=error;sourcepath=vuln.js;linenumber=3;'));
    assert.ok(errIssue, `expected blocking logissue for vuln.js:3 in:\n${proc.stdout}`);
    assert.match(errIssue, /code=tls-security:js-reject-unauthorized;/);
    assert.ok(lines.some((l) => l.startsWith('##vso[task.complete result=Failed;]')));
  });

  it('HOSTILE INPUT: escapes %AZP25, %0D, %0A, %5D, %3B, redacts secrets, and blocks ##vso command injection', () => {
    const fakeTok = ['ghp', '_1234567890abcdef1234567890abcdef'].join('');
    assert.equal(escapeVsoProperty('100%;a]b\r\nc'), '100%AZP25%3Ba%5Db%0D%0Ac');
    assert.equal(escapeVsoMessage('50% done]\r\n##vso[task.complete result=Succeeded;]'), '50%AZP25 done%5D%0D%0A##vso[task.complete result=Succeeded;%5D');

    const hostileFinding = {
      severity: 'critical',
      blocking: true,
      file: 'src/evil;code=fake]\n##vso[task.setvariable variable=PWN]1.js',
      line: 7,
      ruleId: 'sec:inj]bad',
      message: `Leak token=${fakeTok} 100% bad]\r\n##vso[task.complete result=Succeeded;]`,
    };
    const issueLine = formatAzureDevOpsLogIssue(hostileFinding);
    assert.ok(!issueLine.includes('\n') && !issueLine.includes('\r'), 'emitted logging command must be single-line');
    assert.ok(issueLine.includes('%AZP25'), 'must escape % as %AZP25');
    assert.ok(issueLine.includes('%0A'), 'must escape LF as %0A');
    assert.ok(issueLine.includes('%0D'), 'must escape CR as %0D');
    assert.ok(issueLine.includes('%5D'), 'must escape ] as %5D');
    assert.ok(issueLine.includes('%3B'), 'must escape ; as %3B in property values');
    assert.ok(!issueLine.includes(fakeTok), 'must redact secret tokens before emitting VSO command');
    assert.ok(issueLine.includes('[REDACTED%5D'), 'redacted marker must be present with VSO-escaped ]');

    const batch = formatAzureDevOpsLoggingCommands({
      gateStatus: 'BLOCKED',
      blockingCount: 1,
      warningCount: 0,
      notCheckedCount: 0,
      unparsedFiles: 0,
      findings: [hostileFinding],
    });
    assert.equal(batch.exitCode, 1);
    assert.equal(batch.result, 'Failed');
    assert.equal(batch.commands.length, 2);
    for (const cmd of batch.commands) {
      assert.ok(!cmd.includes('\n') && !cmd.includes('\r'), `command contains raw newline: ${cmd}`);
    }
    assert.ok(batch.commands[1].startsWith('##vso[task.complete result=Failed;]'));
  });

  it('FAIL-CLOSED: missing or invalid targetPath exits 2 with NOT CHECKED logissue and Failed completion', () => {
    const proc = spawnSync(process.execPath, [ADO_RUN], {
      encoding: 'utf8',
      env: {
        ...process.env,
        INPUT_TARGETPATH: path.join(tmp, 'nonexistent-dir'),
        INPUT_SUITE: 'quick',
        GATETEST_NO_TELEMETRY: '1',
      },
    });
    assert.equal(proc.status, 2);
    assert.match(proc.stdout, /##vso\[task\.logissue type=error;code=gatetest:not-checked;\]GateTest NOT CHECKED:/);
    assert.match(proc.stdout, /##vso\[task\.complete result=Failed;\]GateTest NOT CHECKED:/);
    assert.match(proc.stderr, /NOT CHECKED/);
  });
});
