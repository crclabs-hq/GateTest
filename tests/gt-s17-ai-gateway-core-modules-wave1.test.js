'use strict';

/**
 * [GT-S.17] AI-Gateway Migration Wave 1 — Control-Pair Regression Suite
 *
 * Verifies that all 5 Wave 1 core/module callers route exclusively through
 * `src/core/ai-gateway.js` (`callModel`), scrubbing planted secrets before
 * outbound HTTP transmission, wrapping untrusted repo data, metering AI usage
 * exactly once, and failing honestly (`notChecked` / explicit error / `certified: false`)
 * on missing keys, provider HTTP errors, and real AbortController timeouts.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ArchitectureDrift = require('../src/modules/architecture-drift');
const IntentVerification = require('../src/modules/intent-verification');
const RegressionPredictor = require('../src/modules/regression-predictor');
const AiReviewModule = require('../src/modules/ai-review');
const { verifyGeneratedTest } = require('../src/core/bidirectional-test-gate');
const { runWithAiUsageMeter } = require('../src/core/ai-gateway');

const PLANTED_ANT = ['sk', 'ant', 'api03', 'PlantedWave1Secret0123456789ab'].join('-');
const PLANTED_AWS = ['AK', 'IA', 'IOSFODNN7WAVE199'].join('');
const CALLER_KEY = ['sk', 'ant', 'api03', 'CallerWave1Key0123456789abcdef'].join('-');

const okJsonResponse = (text) => ({
  ok: true, status: 200,
  text: async () => JSON.stringify({ model: 'claude-haiku-4-5', content: [{ type: 'text', text }], usage: { input_tokens: 300, output_tokens: 100 } }),
});

const errJsonResponse = (status, type, msg) => ({
  ok: false, status,
  text: async () => JSON.stringify({ type: 'error', error: { type, message: msg } }),
});
const truncated429Response = () => errJsonResponse(429, 'rate_limit_error', `${'x'.repeat(280)} ${CALLER_KEY}`);

const abortingFetch = (_url, init) => new Promise((_resolve, reject) => {
  const onAbort = () => { const err = new Error('The operation was aborted'); err.name = 'AbortError'; reject(err); };
  if (init && init.signal && init.signal.aborted) { onAbort(); return; }
  if (init && init.signal) init.signal.addEventListener('abort', onAbort, { once: true });
});

function git(cwd, ...args) {
  execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'ignore' });
}

function makeSecretGitRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s17-w1-repo-'));
  git(root, 'init', '-q');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'CLAUDE.md'), `# Rules\nAll billing calls must go through billingService.\nLegacy note: ${PLANTED_AWS}\n`);
  fs.writeFileSync(path.join(root, 'src', 'billing-normal.js'), 'module.exports = { baseRate: 10 };\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'initial repo setup');

  const secretNamedFile = `src/cfg-${PLANTED_ANT}-${PLANTED_AWS}.js`;
  fs.writeFileSync(path.join(root, secretNamedFile), `const k = "${PLANTED_ANT}";\nmodule.exports = { k };\n`);
  fs.writeFileSync(
    path.join(root, 'src', 'billing-normal.js'),
    `const ant = "${PLANTED_ANT}";\nconst aws = "${PLANTED_AWS}";\nfunction computeSafeTotal(a, b) {\n  return Number(a) + Number(b);\n}\nmodule.exports = { ant, aws, computeSafeTotal };\n`,
  );
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', `add computeSafeTotal helper (${PLANTED_AWS})`);
  return root;
}

function makeRecorder() {
  const checks = [];
  return { checks, addCheck: (name, passed, details = {}) => checks.push({ name, passed, ...details }) };
}

function assertSecretsRedacted(body, expectedNormalText) {
  assert.equal(body.includes(PLANTED_ANT), false, 'planted Anthropic key must never leave process');
  assert.equal(body.includes(PLANTED_AWS), false, 'planted AWS key must never leave process');
  assert.equal(body.includes(CALLER_KEY), false, 'caller API key must never appear in request body');
  assert.ok(body.includes('[REDACTED:anthropic_key]'), 'must contain redacted Anthropic key marker');
  assert.ok(body.includes('[REDACTED:aws_access_key]'), 'must contain redacted AWS key marker');
  assert.ok(body.includes(expectedNormalText), `normal identifier "${expectedNormalText}" must pass through cleanly`);
}

let savedKey;
beforeEach(() => { savedKey = process.env.ANTHROPIC_API_KEY; });
afterEach(() => {
  if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = savedKey;
});
const withApiKey = (val) => {
  if (val === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = val;
};

describe('GT-S.17 Wave 1: ArchitectureDrift routes through ai-gateway', () => {
  it('positive control: redacts planted secrets, keeps normal code, and meters usage once', async () => {
    withApiKey(CALLER_KEY);
    const root = makeSecretGitRepo();
    try {
      const captured = [];
      const rec = makeRecorder();
      const usage = await runWithAiUsageMeter(async (snapshot) => {
        await new ArchitectureDrift().run(rec, {
          projectRoot: root,
          _fetchImpl: async (url, init) => {
            captured.push({ url, body: init.body });
            return okJsonResponse('{"violations":[],"summary":"clean"}');
          },
        });
        return snapshot();
      });
      assert.equal(captured.length, 1);
      assertSecretsRedacted(captured[0].body, 'computeSafeTotal');
      assert.match(captured[0].body, /<untrusted_input label=\\"git_diff\\">/);
      assert.ok(rec.checks.some((c) => c.name === 'architecture-drift:clean' && c.passed === true));
      assert.deepEqual([usage.calls, usage.inputTokens, usage.outputTokens], [1, 300, 100]);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('negative controls: missing key, non-200 error, and real timeout report honest notChecked', async () => {
    const root = makeSecretGitRepo();
    try {
      let calls = 0;
      withApiKey(undefined);
      const noKey = makeRecorder();
      await new ArchitectureDrift().run(noKey, { projectRoot: root, _fetchImpl: async () => { calls += 1; return okJsonResponse('{}'); } });
      assert.equal(calls, 0);
      assert.ok(noKey.checks.some((c) => c.notChecked && c.passed === false && /no key/.test(c.message)));

      withApiKey(CALLER_KEY);
      const httpErr = makeRecorder();
      await new ArchitectureDrift().run(httpErr, {
        projectRoot: root,
        _fetchImpl: async () => errJsonResponse(401, 'authentication_error', `bad key ${CALLER_KEY}`),
      });
      const ncErr = httpErr.checks.find((c) => c.notChecked);
      assert.ok(ncErr && ncErr.passed === false);
      assert.match(ncErr.message, /authentication_error/);
      assert.match(ncErr.message, /401/);
      assert.equal(ncErr.message.includes(CALLER_KEY), false);

      const trunc429 = makeRecorder();
      await new ArchitectureDrift().run(trunc429, { projectRoot: root, _fetchImpl: async () => truncated429Response() });
      assert.match(trunc429.checks.find((c) => c.notChecked).message, /rate_limit_error \(HTTP 429\)/);

      const timedOut = makeRecorder();
      await new ArchitectureDrift().run(timedOut, { projectRoot: root, _timeoutMs: 25, _fetchImpl: abortingFetch });
      const ncTime = timedOut.checks.find((c) => c.notChecked);
      assert.ok(ncTime && ncTime.passed === false);
      assert.match(ncTime.message, /timeout/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('GT-S.17 Wave 1: IntentVerification routes through ai-gateway', () => {
  it('positive control: redacts planted secrets from commit message & diff while preserving normal text', async () => {
    withApiKey(CALLER_KEY);
    const root = makeSecretGitRepo();
    try {
      const captured = [];
      const rec = makeRecorder();
      await new IntentVerification().run(rec, {
        projectRoot: root,
        _fetchImpl: async (url, init) => {
          captured.push({ url, body: init.body });
          return okJsonResponse('{"aligned":true,"confidence":95,"summary":"aligned","risk_level":"low"}');
        },
      });
      assert.equal(captured.length, 1);
      assertSecretsRedacted(captured[0].body, 'add computeSafeTotal helper');
      assert.match(captured[0].body, /<untrusted_input label=\\"commit_message\\">/);
      assert.match(captured[0].body, /<untrusted_input label=\\"git_diff\\">/);
      assert.ok(rec.checks.some((c) => c.name === 'intent-verification:aligned' && c.passed === true));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('negative controls: missing key, non-200 error, and real timeout report honest notChecked', async () => {
    const root = makeSecretGitRepo();
    try {
      withApiKey(undefined);
      const noKey = makeRecorder();
      await new IntentVerification().run(noKey, { projectRoot: root });
      assert.ok(noKey.checks.some((c) => c.notChecked && c.passed === false && /no key/.test(c.message)));

      withApiKey(CALLER_KEY);
      const httpErr = makeRecorder();
      await new IntentVerification().run(httpErr, {
        projectRoot: root,
        _fetchImpl: async () => errJsonResponse(503, 'overloaded_error', `busy for ${CALLER_KEY}`),
      });
      const ncErr = httpErr.checks.find((c) => c.notChecked);
      assert.ok(ncErr && ncErr.passed === false);
      assert.match(ncErr.message, /overloaded_error/);
      assert.equal(ncErr.message.includes(CALLER_KEY), false);

      const trunc429 = makeRecorder();
      await new IntentVerification().run(trunc429, { projectRoot: root, _fetchImpl: async () => truncated429Response() });
      assert.match(trunc429.checks.find((c) => c.notChecked).message, /rate_limit_error \(HTTP 429\)/);

      const timedOut = makeRecorder();
      await new IntentVerification().run(timedOut, { projectRoot: root, _timeoutMs: 25, _fetchImpl: abortingFetch });
      assert.match(timedOut.checks.find((c) => c.notChecked).message, /timeout/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('GT-S.17 Wave 1: RegressionPredictor routes through ai-gateway', () => {
  it('positive control: redacts planted secrets in changed paths/diffstat while preserving normal files', async () => {
    withApiKey(CALLER_KEY);
    const root = makeSecretGitRepo();
    try {
      const captured = [];
      const rec = makeRecorder();
      await new RegressionPredictor().run(rec, {
        projectRoot: root,
        _fetchImpl: async (url, init) => {
          captured.push({ url, body: init.body });
          return okJsonResponse('{"risk_level":"low","top_risk_files":[],"test_gaps":[],"summary":"low risk"}');
        },
      });
      assert.equal(captured.length, 1);
      assertSecretsRedacted(captured[0].body, 'src/billing-normal.js');
      assert.match(captured[0].body, /<untrusted_input label=\\"changed_files\\">/);
      assert.ok(rec.checks.some((c) => c.name === 'regression-predictor:summary' && c.passed === true));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('negative controls: missing key, non-200 error, and real timeout report honest notChecked', async () => {
    const root = makeSecretGitRepo();
    try {
      withApiKey(undefined);
      const noKey = makeRecorder();
      await new RegressionPredictor().run(noKey, { projectRoot: root });
      assert.ok(noKey.checks.some((c) => c.notChecked && c.passed === false && /no key/.test(c.message)));

      withApiKey(CALLER_KEY);
      const httpErr = makeRecorder();
      await new RegressionPredictor().run(httpErr, { projectRoot: root, _fetchImpl: async () => truncated429Response() });
      const ncErr = httpErr.checks.find((c) => c.notChecked);
      assert.ok(ncErr && ncErr.passed === false);
      assert.match(ncErr.message, /rate_limit_error \(HTTP 429\)/);
      assert.equal(ncErr.message.includes(CALLER_KEY), false);

      const timedOut = makeRecorder();
      await new RegressionPredictor().run(timedOut, { projectRoot: root, _timeoutMs: 25, _fetchImpl: abortingFetch });
      assert.match(timedOut.checks.find((c) => c.notChecked).message, /timeout/);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('GT-S.17 Wave 1: bidirectional-test-gate routes through ai-gateway', () => {
  const buggySrc = `'use strict';\nconst ant = "${PLANTED_ANT}";\nconst aws = "${PLANTED_AWS}";\nmodule.exports = { ant, aws, computeSum: () => -1 };\n`;
  const fixedSrc = `'use strict';\nconst ant = "${PLANTED_ANT}";\nconst aws = "${PLANTED_AWS}";\nmodule.exports = { ant, aws, computeSum: () => 42 };\n`;
  const toothless = "'use strict';\nconst { test } = require('node:test');\nconst assert = require('node:assert/strict');\ntest('weak', () => { assert.ok(true); });\n";
  const repaired = "'use strict';\nconst { test } = require('node:test');\nconst assert = require('node:assert/strict');\nconst { computeSum } = require('./src');\ntest('checks 42', () => { assert.equal(computeSum(), 42); });\n";

  it('positive control: correction loop redacts planted secrets and certifies repaired test', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s17-bidir-'));
    const srcPath = path.join(dir, 'src.js');
    const testPath = path.join(dir, 'calc.test.js');
    fs.writeFileSync(srcPath, fixedSrc, 'utf8');
    fs.writeFileSync(testPath, toothless, 'utf8');
    try {
      const captured = [];
      const out = await verifyGeneratedTest({
        testPath,
        sourceFilePath: srcPath,
        originalContent: buggySrc,
        fixedContent: fixedSrc,
        apiKey: CALLER_KEY,
        maxCorrections: 1,
        _fetchImpl: async (url, init) => {
          captured.push({ url, body: init.body });
          return okJsonResponse(repaired);
        },
      });
      assert.equal(captured.length, 1);
      assertSecretsRedacted(captured[0].body, 'computeSum');
      assert.match(captured[0].body, /<untrusted_input label=\\"original_source\\">/);
      assert.equal(out.certified, true);
      assert.equal(out.correctionsMade, 1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('negative controls: missing key, non-200 error, and real timeout never fake-certify', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s17-bidir-neg-'));
    const srcPath = path.join(dir, 'src.js');
    const testPath = path.join(dir, 'calc.test.js');
    fs.writeFileSync(srcPath, fixedSrc, 'utf8');
    fs.writeFileSync(testPath, toothless, 'utf8');
    try {
      let calls = 0;
      const noKey = await verifyGeneratedTest({
        testPath, sourceFilePath: srcPath, originalContent: buggySrc, fixedContent: fixedSrc,
        apiKey: '', maxCorrections: 1, _fetchImpl: async () => { calls += 1; return okJsonResponse(repaired); },
      });
      assert.equal(calls, 0);
      assert.equal(noKey.certified, false);
      assert.equal(noKey.finalTestContent, null);

      const errOut = await verifyGeneratedTest({
        testPath, sourceFilePath: srcPath, originalContent: buggySrc, fixedContent: fixedSrc,
        apiKey: CALLER_KEY, maxCorrections: 1,
        _fetchImpl: async () => errJsonResponse(500, 'api_error', `boom ${CALLER_KEY}`),
      });
      assert.equal(errOut.certified, false);
      assert.equal(errOut.correctionsMade, 0);

      const timeoutOut = await verifyGeneratedTest({
        testPath, sourceFilePath: srcPath, originalContent: buggySrc, fixedContent: fixedSrc,
        apiKey: CALLER_KEY, maxCorrections: 1, _timeoutMs: 25, _fetchImpl: abortingFetch,
      });
      assert.equal(timeoutOut.certified, false);
      assert.equal(timeoutOut.correctionsMade, 0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('GT-S.17 Wave 1: AiReviewModule routes through ai-gateway', () => {
  it('positive control: redacts planted secrets, keeps normal code, and meters usage once', async () => {
    withApiKey(CALLER_KEY);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s17-airev-'));
    fs.writeFileSync(
      path.join(dir, 'invoice.js'),
      `const secret = "${PLANTED_ANT}";\nconst aws = "${PLANTED_AWS}";\nfunction formatInvoiceTotal(n) { return Number(n) * 2; }\nmodule.exports = { secret, aws, formatInvoiceTotal };\n`,
    );
    try {
      const captured = [];
      const rec = makeRecorder();
      const usage = await runWithAiUsageMeter(async (snapshot) => {
        await new AiReviewModule().run(rec, {
          projectRoot: dir,
          _runnerOptions: { diffOnly: true, changedFiles: ['invoice.js'] },
          _fetchImpl: async (url, init) => {
            captured.push({ url, body: init.body });
            return okJsonResponse('{"issues":[],"summary":"clean review"}');
          },
        });
        return snapshot();
      });
      assert.equal(captured.length, 1);
      assertSecretsRedacted(captured[0].body, 'formatInvoiceTotal');
      assert.match(captured[0].body, /<untrusted_input label=\\"review_files\\">/);
      assert.ok(rec.checks.some((c) => c.name === 'ai-review:clean' && c.passed === true));
      assert.deepEqual([usage.calls, usage.inputTokens, usage.outputTokens], [1, 300, 100]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('negative controls: missing key emits notChecked; non-200 error & timeout emit ai-review:error without secret leak', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s17-airev-neg-'));
    fs.writeFileSync(path.join(dir, 'invoice.js'), 'module.exports = { ok: true };\n');
    const cfg = (extra) => ({ projectRoot: dir, _runnerOptions: { diffOnly: true, changedFiles: ['invoice.js'] }, ...extra });
    try {
      withApiKey(undefined);
      const noKey = makeRecorder();
      await new AiReviewModule().run(noKey, cfg({}));
      assert.ok(noKey.checks.some((c) => c.name === 'ai-review:not-configured' && c.notChecked === true));

      withApiKey(CALLER_KEY);
      const httpErr = makeRecorder();
      await new AiReviewModule().run(httpErr, cfg({
        _fetchImpl: async () => errJsonResponse(401, 'authentication_error', `invalid key ${CALLER_KEY}`),
      }));
      const errCheck = httpErr.checks.find((c) => c.name === 'ai-review:error');
      assert.ok(errCheck && errCheck.passed === false && errCheck.severity === 'warning');
      assert.equal(httpErr.checks.some((c) => c.name === 'ai-review:clean'), false);
      assert.equal(JSON.stringify(errCheck).includes(CALLER_KEY), false);

      const err200 = makeRecorder();
      await new AiReviewModule().run(err200, cfg({
        _fetchImpl: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ error: { type: 'api_error', message: `echoed ${CALLER_KEY} ${PLANTED_AWS}` } }) }),
      }));
      const err200Check = err200.checks.find((c) => c.name === 'ai-review:error');
      assert.ok(err200Check && err200Check.passed === false);
      assert.equal(err200.checks.some((c) => c.name === 'ai-review:clean'), false);
      assert.equal(JSON.stringify(err200Check).includes(CALLER_KEY), false);
      assert.equal(JSON.stringify(err200Check).includes(PLANTED_AWS), false);
      assert.match(err200Check.diagnostic || '', /\[REDACTED:/);

      const timedOut = makeRecorder();
      await new AiReviewModule().run(timedOut, cfg({ _timeoutMs: 25, _fetchImpl: abortingFetch }));
      const toCheck = timedOut.checks.find((c) => c.name === 'ai-review:error');
      assert.ok(toCheck && toCheck.passed === false);
      assert.match(toCheck.diagnostic || '', /timed out/i);
      assert.equal(timedOut.checks.some((c) => c.name === 'ai-review:clean'), false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
