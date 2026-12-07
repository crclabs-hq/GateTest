'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { parseArgs } = require('../src/core/cli-args');
const { verifyEstateReportSubmission, SUBMIT_FAILURE_EXIT_CODE, MAX_REPORT_BYTES } = require('../src/core/estate-daily-intake');
const { buildProvenance } = require('../src/core/report-provenance');
const {
  submitEstateReport,
  validateEndpointUrl,
  parseRepoFromRemoteUrl,
  resolveSubmitRepo,
} = require('../src/core/estate-submit-client');

const CLI_BIN = path.resolve(__dirname, '..', 'bin', 'gatetest.js');
const REPO_SLUG = 'ccantynz/gatetest';
const COMMIT_SHA = 'b1c2d3e4f5a60718293a4b5c6d7e8f9012345678';
const FIXTURE_AUTH = 'fixture-estate-bearer-2026';
const FIXTURE_HMAC_GOOD = 'fixture-estate-hmac-good-2026';
const FIXTURE_HMAC_BAD = 'fixture-estate-hmac-wrong-2026';

function makeTempRepo({ brokenSyntax = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f240-cli-'));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'index.js'), brokenSyntax ? 'function broken( {\n' : 'const ok = 1;\nmodule.exports = { ok };\n');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture-repo', version: '1.0.0' }));
  fs.writeFileSync(path.join(dir, '.gatetest.json'), JSON.stringify({ suites: { full: ['syntax'], quick: ['syntax'] } }));
  fs.mkdirSync(path.join(dir, '.git', 'refs', 'heads'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(dir, '.git', 'refs', 'heads', 'main'), `${COMMIT_SHA}\n`);
  fs.writeFileSync(path.join(dir, '.git', 'config'), `[remote "origin"]\n\turl = https://merjax.com/${REPO_SLUG}.git\n`);
  return dir;
}

function runCli(args, envOverrides = {}) {
  const env = { ...process.env, GATETEST_NO_TELEMETRY: '1' };
  for (const k of ['CI', 'GITHUB_ACTIONS', 'GITHUB_REPOSITORY', 'GATETEST_OFFLINE', 'GATETEST_ESTATE_INTAKE_TOKEN', 'GATETEST_REPORT_SIGNING_KEY', 'GATETEST_ESTATE_INTAKE_URL', 'GATETEST_ESTATE_REPO']) {
    delete env[k];
  }
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k]; else env[k] = v;
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', reject);
    child.on('close', (code) => resolve({ status: code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }));
  });
}

function makeUnitReport({ suite = 'full', commit = COMMIT_SHA } = {}) {
  const ts = new Date().toISOString();
  const results = [{ module: 'syntax', status: 'passed', checks: [] }];
  const provenance = buildProvenance({ suite, timestamp: ts, gateStatus: 'PASSED', results, git: { commit } }, { env: {} });
  return {
    schemaVersion: 1,
    gatetest: { version: provenance.engine.version, timestamp: ts, gateStatus: 'PASSED' },
    summary: { duration: 5, modules: { total: 1, passed: 1, failed: 0, skipped: 0, notLoaded: 0 }, checks: { total: 1, passed: 1, failed: 0, blockingErrors: 0 }, deferred: [], notChecked: [], skippedNotChecked: [], enforcing: true, nothingChecked: false, budgetLimited: false, interrupted: null },
    results, failures: [], findings: [], findingSummary: { total: 0, blocking: 0 }, overrides: [], flaky: [], deprecated: [], provenance,
  };
}

describe('GT-F.240 CLI --submit flag and ADR-027 estate intake client', () => {
  let server;
  let endpointUrl;
  let received = [];

  before(async () => {
    server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const auth = req.headers.authorization || '';
        const repo = String(req.headers['x-gatetest-repo'] || '');
        const commit = String(req.headers['x-gatetest-commit'] || '');
        received.push({ url: req.url, auth, repo, commit, bytes: Buffer.byteLength(raw, 'utf8') });
        res.setHeader('Content-Type', 'application/json');
        if (auth !== `Bearer ${FIXTURE_AUTH}`) {
          res.statusCode = 401;
          res.end(JSON.stringify({ ok: false, accepted: false, code: 'invalid-key' }));
          return;
        }
        const report = JSON.parse(raw);
        const verified = verifyEstateReportSubmission({
          repo,
          tokenRepo: REPO_SLUG,
          signingKey: FIXTURE_HMAC_GOOD,
          payloadBytes: Buffer.byteLength(raw, 'utf8'),
          report,
          commitSha: commit || undefined,
        });
        res.statusCode = verified.statusCode;
        if (!verified.ok) {
          res.end(JSON.stringify({ ok: false, accepted: false, code: verified.code, detail: verified.detail }));
          return;
        }
        res.end(JSON.stringify({ ok: true, accepted: true, duplicate: false, id: 101, record: verified.record }));
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    endpointUrl = `http://127.0.0.1:${server.address().port}/api/estate/intake`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('parseArgs accepts --submit / --submit-url / --submit-repo and flags typo --submitt', () => {
    const ok = parseArgs(['--submit', '--submit-repo', REPO_SLUG, '--submit-url', 'https://gatetest.io/api/estate/intake']);
    assert.deepEqual([ok.submit, ok.submitRepo, ok.submitUrl, ok.unknownArgs], [true, REPO_SLUG, 'https://gatetest.io/api/estate/intake', undefined]);
    const typo = parseArgs(['--submitt']);
    assert.equal(typo.submit, undefined);
    assert.equal(typo.unknownArgs[0].arg, '--submitt');
    assert.equal(typo.unknownArgs[0].suggestion, '--submit');
    assert.deepEqual(parseArgs(['--submit-repo']).missingValues, ['--submit-repo']);
    assert.equal(parseArgs(['--submit=true']).invalidValues[0].arg, '--submit');
  });

  it('real CLI --suite full --submit round-trips through real verifyEstateReportSubmission (PASSED + BLOCKED + wrong key)', async () => {
    const cleanDir = makeTempRepo({ brokenSyntax: false });
    const badDir = makeTempRepo({ brokenSyntax: true });
    try {
      received = [];
      const pass = await runCli(['--suite', 'full', '--json', '--submit', '--submit-url', endpointUrl, '--submit-repo', REPO_SLUG, '--no-artifacts', '--project', cleanDir], {
        GATETEST_ESTATE_INTAKE_TOKEN: FIXTURE_AUTH,
        GATETEST_REPORT_SIGNING_KEY: FIXTURE_HMAC_GOOD,
      });
      assert.equal(pass.status, 0, pass.stderr);
      assert.equal(JSON.parse(pass.stdout).exitCode, 0);
      assert.match(pass.stderr, /SUBMIT: ACCEPTED id=101 repo=ccantynz\/gatetest sha=b1c2d3e4/);
      assert.equal(received.length, 1);
      assert.deepEqual([received[0].auth, received[0].repo, received[0].commit], [`Bearer ${FIXTURE_AUTH}`, REPO_SLUG, COMMIT_SHA]);

      // Wrong signing key -> server rejects with 422 bad-signature -> CLI exits 4, secrets never leaked.
      const badKey = await runCli(['--suite', 'full', '--submit', '--submit-url', endpointUrl, '--submit-repo', REPO_SLUG, '--no-artifacts', '--project', cleanDir], {
        GATETEST_ESTATE_INTAKE_TOKEN: FIXTURE_AUTH,
        GATETEST_REPORT_SIGNING_KEY: FIXTURE_HMAC_BAD,
      });
      assert.equal(badKey.status, SUBMIT_FAILURE_EXIT_CODE);
      assert.match(badKey.stderr, /SUBMIT: REJECTED 422 bad-signature/);
      for (const secret of [FIXTURE_AUTH, FIXTURE_HMAC_BAD]) {
        assert.equal((badKey.stdout + badKey.stderr).includes(secret), false);
      }

      // BLOCKED scan preserves exit 1 on both accepted and rejected submissions.
      const blkOk = await runCli(['--suite', 'full', '--no-enforce-standing', '--submit', '--submit-url', endpointUrl, '--submit-repo', REPO_SLUG, '--no-artifacts', '--project', badDir], {
        GATETEST_ESTATE_INTAKE_TOKEN: FIXTURE_AUTH,
        GATETEST_REPORT_SIGNING_KEY: FIXTURE_HMAC_GOOD,
      });
      assert.equal(blkOk.status, 1, blkOk.stderr);
      assert.match(blkOk.stdout + blkOk.stderr, /SUBMIT: ACCEPTED id=101/);
      const blkRej = await runCli(['--suite', 'full', '--no-enforce-standing', '--submit', '--submit-url', endpointUrl, '--submit-repo', REPO_SLUG, '--no-artifacts', '--project', badDir], {
        GATETEST_ESTATE_INTAKE_TOKEN: FIXTURE_AUTH,
        GATETEST_REPORT_SIGNING_KEY: FIXTURE_HMAC_BAD,
      });
      assert.equal(blkRej.status, 1);
      assert.match(blkRej.stderr, /SUBMIT: REJECTED 422 bad-signature/);
    } finally {
      fs.rmSync(cleanDir, { recursive: true, force: true });
      fs.rmSync(badDir, { recursive: true, force: true });
    }
  });

  it('fails closed with exit 4 and ZERO network egress on missing credentials, offline/sovereign, baseline, diff, report-only, and non-full suite', async () => {
    const dir = makeTempRepo();
    try {
      received = [];
      const fullEnv = { GATETEST_ESTATE_INTAKE_TOKEN: FIXTURE_AUTH, GATETEST_REPORT_SIGNING_KEY: FIXTURE_HMAC_GOOD };
      const base = ['--submit', '--submit-url', endpointUrl, '--submit-repo', REPO_SLUG, '--no-artifacts', '--project', dir];
      const cases = [
        [['--suite', 'full', ...base], { GATETEST_REPORT_SIGNING_KEY: FIXTURE_HMAC_GOOD }],
        [['--suite', 'full', ...base], { GATETEST_ESTATE_INTAKE_TOKEN: FIXTURE_AUTH }],
        [['--suite', 'full', '--offline', ...base], fullEnv],
        [['--suite', 'full', '--sovereign', ...base], fullEnv],
        [['--suite', 'full', ...base], { ...fullEnv, GATETEST_OFFLINE: 'true' }],
        [['--suite', 'quick', ...base], fullEnv],
        [['--suite', 'full', '--baseline', ...base], fullEnv],
        [['--suite', 'full', '--diff', ...base], fullEnv],
        [['--suite', 'full', '--report-only', ...base], fullEnv],
      ];
      for (const [cliArgs, env] of cases) {
        const res = await runCli(cliArgs, env);
        assert.equal(res.status, SUBMIT_FAILURE_EXIT_CODE, `expected exit 4 for ${cliArgs.join(' ')}: ${res.stderr}`);
        assert.match(res.stderr, /SUBMIT: NOT SENT/);
      }
      assert.equal(received.length, 0, 'expected ZERO network requests across all fail-closed cases');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validates endpoint URLs, repo slugs, payload size limits, and redacts leaked secrets in network errors', async () => {
    assert.equal(validateEndpointUrl('https://gatetest.io/api/estate/intake', false).ok, true);
    assert.equal(validateEndpointUrl('http://127.0.0.1:4321/api/estate/intake', true).ok, true);
    assert.equal(validateEndpointUrl('http://localhost:4321/api/estate/intake', true).ok, true);
    for (const bad of ['http://127.0.0.1:4321/intake', 'http://example.com/intake', 'https://u:p@gatetest.io/intake', 'file:///etc/passwd', 'ftp://gatetest.io/intake']) {
      assert.equal(validateEndpointUrl(bad, bad !== 'http://127.0.0.1:4321/intake').ok, false, `expected reject: ${bad}`);
    }
    assert.equal(parseRepoFromRemoteUrl('https://merjax.com/ccantynz/gatetest.git'), 'ccantynz/gatetest');
    assert.equal(parseRepoFromRemoteUrl('git@merjax.com:ccantynz/tallrig.git'), 'ccantynz/tallrig');
    assert.equal(resolveSubmitRepo({ repo: '../bad', env: { GITHUB_REPOSITORY: REPO_SLUG } }).ok, false);

    let calls = 0;
    const huge = makeUnitReport();
    huge.findings = [{ msg: 'x'.repeat(MAX_REPORT_BYTES + 100) }];
    const tooBig = await submitEstateReport({ report: huge, repo: REPO_SLUG, endpointUrl, token: FIXTURE_AUTH, signingKey: FIXTURE_HMAC_GOOD, env: {}, fetchImpl: async () => { calls++; } });
    assert.deepEqual([tooBig.ok, tooBig.exitCode, tooBig.code, calls], [false, SUBMIT_FAILURE_EXIT_CODE, 'too-large', 0]);

    const leaked = await submitEstateReport({
      report: makeUnitReport(), repo: REPO_SLUG, endpointUrl, token: FIXTURE_AUTH, signingKey: FIXTURE_HMAC_GOOD, env: {},
      fetchImpl: async () => { throw new Error(`ECONNREFUSED Bearer ${FIXTURE_AUTH} key=${FIXTURE_HMAC_GOOD}`); },
    });
    assert.deepEqual([leaked.ok, leaked.exitCode], [false, SUBMIT_FAILURE_EXIT_CODE]);
    assert.equal(leaked.message.includes(FIXTURE_AUTH) || leaked.message.includes(FIXTURE_HMAC_GOOD), false);

    // Budgeted/capped report fails closed locally before fetch; hostile 200 id is sanitized & scrubbed.
    const capped = makeUnitReport();
    capped.provenance.honesty.budgetLimited = true;
    const capRes = await submitEstateReport({ report: capped, repo: REPO_SLUG, endpointUrl, token: FIXTURE_AUTH, signingKey: FIXTURE_HMAC_GOOD, env: {}, fetchImpl: async () => { calls++; } });
    assert.deepEqual([capRes.ok, capRes.exitCode, capRes.code, calls], [false, SUBMIT_FAILURE_EXIT_CODE, 'not-full', 0]);

    for (const badId of [`leak-${FIXTURE_AUTH}-${FIXTURE_HMAC_GOOD}\ninjected`, `leak-${FIXTURE_AUTH}-${FIXTURE_HMAC_GOOD}`]) {
      const okRes = await submitEstateReport({
        report: makeUnitReport(), repo: REPO_SLUG, endpointUrl, token: FIXTURE_AUTH, signingKey: FIXTURE_HMAC_GOOD, env: {},
        fetchImpl: async () => ({ status: 200, json: async () => ({ ok: true, accepted: true, id: badId }) }),
      });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.message.includes(FIXTURE_AUTH) || okRes.message.includes(FIXTURE_HMAC_GOOD) || /[\r\n]/.test(okRes.message), false, okRes.message);
    }
  });
});
