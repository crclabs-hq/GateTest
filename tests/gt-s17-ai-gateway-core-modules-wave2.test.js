'use strict';

/**
 * [GT-S.17] AI-Gateway Migration Wave 2 — Control-Pair Regression Suite
 *
 * Verifies that all 4 Wave 2 core/lib/script callers route exclusively through
 * `src/core/ai-gateway.js` (`callModel` + `untrusted`), scrubbing planted secrets
 * before outbound HTTP transmission, wrapping untrusted inputs, metering usage
 * once per call, and failing closed on missing keys, HTTP 429/5xx, HTTP 200
 * error envelopes, and real AbortController timeouts with zero secret leakage.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { callClaude, _callClaudeOnce, buildClaudePrompt, parseClaudeResponse } = require('../lib/ai-ci-fixer-claude');
const fixerCore = require('../lib/ai-ci-fixer-core');
const { anthropicJudge, Caps, judgeAll } = require('../scripts/lib/judge/client');
const AgenticModule = require('../src/modules/agentic');
const { runFixOrchestration } = require('../src/core/cli-fix-orchestrator');
const { callModel, runWithAiUsageMeter } = require('../src/core/ai-gateway');

const PLANTED_ANT = ['sk', 'ant', 'api03', 'PlantedWave2Secret0123456789ab'].join('-');
const PLANTED_AWS = ['AK', 'IA', 'IOSFODNN7WAVE299'].join('');
const CALLER_KEY = ['sk', 'ant', 'api03', 'CallerWave2Key0123456789abcdef'].join('-');
const CUSTOM_RAW_TOKEN = 'custom-proxy-token-ZX99887766';
const PADDED_CUSTOM_KEY = `  ${CUSTOM_RAW_TOKEN}\n`;

const okResp = (text, inTok = 240, outTok = 80) => ({
  ok: true, status: 200,
  text: async () => JSON.stringify({ model: 'claude-haiku-4-5', content: [{ type: 'text', text }], usage: { input_tokens: inTok, output_tokens: outTok } }),
});

const errResp = (status, type, msg, headers = {}) => ({
  ok: false, status, headers,
  text: async () => JSON.stringify({ type: 'error', error: { type, message: msg } }),
});

const http200ErrResp = () => ({
  ok: true, status: 200,
  text: async () => JSON.stringify({ error: { type: 'api_error', message: `echoed ${CALLER_KEY} ${PLANTED_AWS}` } }),
});

const abortingFetch = (_url, init) => new Promise((_resolve, reject) => {
  const onAbort = () => { const err = new Error('The operation was aborted'); err.name = 'AbortError'; reject(err); };
  if (init && init.signal && init.signal.aborted) { onAbort(); return; }
  if (init && init.signal) init.signal.addEventListener('abort', onAbort, { once: true });
});

function assertSecretsScrubbed(body, normalText) {
  assert.equal(body.includes(PLANTED_ANT), false, 'planted Anthropic key must never leave process');
  assert.equal(body.includes(PLANTED_AWS), false, 'planted AWS key must never leave process');
  assert.equal(body.includes(CALLER_KEY), false, 'caller API key must never appear in request body');
  assert.ok(body.includes('[REDACTED:anthropic_key]'), 'expected [REDACTED:anthropic_key] marker');
  assert.ok(body.includes('[REDACTED:aws_access_key]'), 'expected [REDACTED:aws_access_key] marker');
  assert.ok(body.includes(normalText), `expected normal text "${normalText}" to pass intact`);
}

function assertNoLeak(text) {
  const str = String(text || '');
  for (const s of [CALLER_KEY, PLANTED_ANT, PLANTED_AWS]) assert.equal(str.includes(s), false, 'secret leaked');
}

function makeRecorder() {
  const checks = [];
  return { checks, addCheck: (name, passed, details = {}) => checks.push({ name, passed, ...details }) };
}

let savedKey;
beforeEach(() => { savedKey = process.env.ANTHROPIC_API_KEY; });
afterEach(() => {
  if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY;
  else process.env.ANTHROPIC_API_KEY = savedKey;
});

describe('GT-S.17 Wave 2: lib/ai-ci-fixer-claude routes through ai-gateway', () => {
  it('positive control: scrubs planted secrets, fences untrusted input, parses patches, and meters once', async () => {
    const prompt = buildClaudePrompt(`FAIL ${PLANTED_AWS}`, [
      { path: 'src/math.js', content: `const k = "${PLANTED_ANT}";\nfunction computeSafeDelta(a, b) { return a + b; }\n` },
    ]);
    const captured = [];
    const patchReply = 'FILE: src/math.js\nPATCH:\nfunction computeSafeDelta(a, b) { return Number(a) - Number(b); }\nEND_PATCH';
    const { text, usage } = await runWithAiUsageMeter(async (snap) => ({
      text: await callClaude({
        apiKey: CALLER_KEY, model: 'claude-haiku-4-5', system: 'Fix CI cleanly.', user: prompt,
        fetchImpl: async (url, init) => { captured.push({ url, body: init.body }); return okResp(patchReply); },
      }),
      usage: snap(),
    }));
    assert.equal(captured.length, 1);
    assertSecretsScrubbed(captured[0].body, 'computeSafeDelta');
    assert.match(captured[0].body, /<untrusted_input label=\\"ci_fixer_input\\">/);
    assert.deepEqual(parseClaudeResponse(text, [{ path: 'src/math.js' }]).map((p) => p.file), ['src/math.js']);
    assert.deepEqual([usage.calls, usage.inputTokens, usage.outputTokens], [1, 240, 80]);
  });

  it('negative controls: missing key, 429 retry-after, 500, HTTP 200 error envelope, and timeout never leak secrets', async () => {
    let calls = 0;
    await assert.rejects(
      () => _callClaudeOnce({ apiKey: '', model: 'm', system: 's', user: 'u', fetchImpl: async () => { calls += 1; return okResp('ok'); } }),
      /No API key/i,
    );
    assert.equal(calls, 0);

    const sleeps = [];
    let attempt = 0;
    const retried = await callClaude({
      apiKey: CALLER_KEY, model: 'm', system: 's', user: 'u',
      sleep: async (ms) => { sleeps.push(ms); },
      fetchImpl: async () => {
        attempt += 1;
        if (attempt === 1) return errResp(429, 'rate_limit_error', `limit for ${CALLER_KEY}`, { 'retry-after': '4' });
        return okResp('recovered');
      },
    });
    assert.equal(retried, 'recovered');
    assert.deepEqual(sleeps, [4000]);

    await assert.rejects(
      () => _callClaudeOnce({ apiKey: CALLER_KEY, model: 'm', system: 's', user: 'u', fetchImpl: async () => errResp(500, 'api_error', `boom ${CALLER_KEY}`) }),
      (err) => { assert.match(err.message, /500/); assertNoLeak(err.message); return true; },
    );

    await assert.rejects(
      () => _callClaudeOnce({ apiKey: CALLER_KEY, model: 'm', system: 's', user: 'u', fetchImpl: async () => http200ErrResp() }),
      (err) => { assert.match(err.message, /\[REDACTED:/); assertNoLeak(err.message); return true; },
    );

    await assert.rejects(
      () => _callClaudeOnce({ apiKey: CALLER_KEY, model: 'm', system: 's', user: 'u', timeoutMs: 25, fetchImpl: abortingFetch }),
      (err) => { assert.match(err.message, /timed out/i); assert.equal(err._code, 'ETIMEDOUT'); return true; },
    );
  });
});

describe('GT-S.17 Wave 2: scripts/lib/judge/client routes through ai-gateway', () => {
  const samplePacket = {
    identity: 'inj:eval:src/app.js:3', codeHash: 'abc123', ruleId: 'inj:eval', file: 'src/app.js', line: 3,
    message: 'eval of input', startLine: 1, endLine: 4,
    code: [
      { n: 1, text: `const k = "${PLANTED_ANT}";` }, { n: 2, text: `const aws = "${PLANTED_AWS}";` },
      { n: 3, text: 'function runSafeEval(x) { return eval(x); }' }, { n: 4, text: '}' },
    ],
    codeText: `const k = "${PLANTED_ANT}";\nconst aws = "${PLANTED_AWS}";\nfunction runSafeEval(x) { return eval(x); }\n}`,
  };

  it('positive control: scrubs secrets, wraps judge_packet, preserves temperature=0, and meters once per call', async () => {
    const captured = [];
    const judge = anthropicJudge({
      apiKey: CALLER_KEY,
      fetchImpl: async (url, init) => {
        captured.push({ url, body: init.body });
        return okResp(JSON.stringify({ label: 'TP', evidence: 'function runSafeEval(x) { return eval(x); }', reason: 'confirmed' }), 150, 40);
      },
    });
    const { rows, usage } = await runWithAiUsageMeter(async (snap) => ({
      rows: await judgeAll({
        packets: [samplePacket], judge,
        models: { 'ai-a': 'claude-haiku-4-5', 'ai-b': 'claude-haiku-4-5' },
        caps: new Caps({ maxCalls: 5, maxUsd: 5 }),
      }),
      usage: snap(),
    }));
    assert.equal(captured.length, 2);
    assertSecretsScrubbed(captured[0].body, 'runSafeEval');
    assert.match(captured[0].body, /<untrusted_input label=\\"judge_packet\\">/);
    assert.equal(JSON.parse(captured[0].body).temperature, 0);
    assert.deepEqual([rows[0].a.valid, rows[0].a.label], [true, 'TP']);
    assert.deepEqual([usage.calls, usage.inputTokens, usage.outputTokens], [2, 300, 80]);
  });

  it('negative controls: missing key, 429, 503, HTTP 200 error envelope, and timeout fail closed without secret leak', async () => {
    let calls = 0;
    const noKeyJudge = anthropicJudge({ apiKey: '', fetchImpl: async () => { calls += 1; return okResp('{}'); } });
    await assert.rejects(() => noKeyJudge({ model: 'm', system: 's', user: 'u' }), /No API key/i);
    assert.equal(calls, 0);
    for (const [status, type] of [[429, 'rate_limit_error'], [503, 'overloaded_error']]) {
      const failJudge = anthropicJudge({ apiKey: CALLER_KEY, fetchImpl: async () => errResp(status, type, `err ${CALLER_KEY}`) });
      await assert.rejects(() => failJudge({ model: 'm', system: 's', user: 'u' }), (err) => { assert.match(err.message, new RegExp(`HTTP ${status}`)); assertNoLeak(err.message); return true; });
    }
    const err200Judge = anthropicJudge({ apiKey: CALLER_KEY, fetchImpl: async () => http200ErrResp() });
    await assert.rejects(() => err200Judge({ model: 'm', system: 's', user: 'u' }), (err) => { assert.match(err.message, /\[REDACTED:/); assertNoLeak(err.message); return true; });
    const rows = await judgeAll({
      packets: [samplePacket], judge: anthropicJudge({ apiKey: CALLER_KEY, timeoutMs: 25, fetchImpl: abortingFetch }),
      models: { 'ai-a': 'claude-haiku-4-5', 'ai-b': 'claude-haiku-4-5' }, caps: new Caps({ maxCalls: 5, maxUsd: 5 }),
    });
    assert.equal(rows[0].a.notChecked, true);
    assert.match(rows[0].a.invalidReason, /timed out/i);
    assertNoLeak(rows[0].a.invalidReason);
  });
});

describe('GT-S.17 Wave 2: src/modules/agentic routes through ai-gateway', () => {
  function makeAgenticDir() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s17-agentic-'));
    fs.writeFileSync(
      path.join(dir, 'auth-helper.js'),
      `const ant = "${PLANTED_ANT}";\nconst aws = "${PLANTED_AWS}";\nfunction verifySessionToken(t) { return Boolean(t); }\nmodule.exports = { ant, aws, verifySessionToken };\n`,
    );
    return dir;
  }

  it('positive control: scrubs secrets across plan + execute, fences untrusted inputs, and meters once per call', async () => {
    process.env.ANTHROPIC_API_KEY = CALLER_KEY;
    const dir = makeAgenticDir();
    try {
      const captured = [];
      const rec = makeRecorder();
      const usage = await runWithAiUsageMeter(async (snap) => {
        await new AgenticModule().run(rec, {
          projectRoot: dir,
          _memory: { fingerprint: { languages: { js: 1 }, frameworks: [`note-${PLANTED_ANT}`] }, recurring: [`issue-${PLANTED_AWS}`] },
          _fetchImpl: async (url, init) => {
            captured.push({ url, body: init.body });
            if (captured.length === 1) {
              return okResp(JSON.stringify({ rationale: 'Check auth', investigations: [{ file: 'auth-helper.js', hypothesis: 'Token check too weak' }] }), 200, 50);
            }
            return okResp(JSON.stringify({ verdict: 'confirmed', findings: [{ line: 3, severity: 'warning', title: 'Weak token check', explanation: 'Only checks truthiness', suggestion: 'Verify signature' }] }), 300, 90);
          },
        });
        return snap();
      });
      assert.equal(captured.length, 2);
      assertSecretsScrubbed(captured[0].body, 'auth-helper.js');
      assert.match(captured[0].body, /<untrusted_input label=\\"codebase_memory\\">/);
      assert.match(captured[0].body, /<untrusted_input label=\\"source_files\\">/);
      assertSecretsScrubbed(captured[1].body, 'verifySessionToken');
      assert.match(captured[1].body, /<untrusted_input label=\\"file_content\\">/);
      assert.ok(rec.checks.some((c) => c.name === 'agentic:finding:auth-helper.js:3' && c.passed === false));
      assert.ok(rec.checks.some((c) => c.name === 'agentic:complete' && c.passed === true));
      assert.deepEqual([usage.calls, usage.inputTokens, usage.outputTokens], [2, 500, 140]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('negative controls: missing key, 429, 503, HTTP 200 error envelope, and timeout fail honestly without leaking secrets', async () => {
    const dir = makeAgenticDir();
    try {
      delete process.env.ANTHROPIC_API_KEY;
      let calls = 0;
      const noKey = makeRecorder();
      await new AgenticModule().run(noKey, { projectRoot: dir, _memory: {}, _fetchImpl: async () => { calls += 1; return okResp('{}'); } });
      assert.equal(calls, 0);
      assert.ok(noKey.checks.some((c) => c.name === 'agentic:not-configured' && c.notChecked === true));

      process.env.ANTHROPIC_API_KEY = CALLER_KEY;
      for (const [status, type] of [[429, 'rate_limit_error'], [503, 'overloaded_error']]) {
        const rec = makeRecorder();
        await new AgenticModule().run(rec, { projectRoot: dir, _memory: {}, _fetchImpl: async () => errResp(status, type, `fail ${CALLER_KEY}`) });
        const errCheck = rec.checks.find((c) => c.name === 'agentic:plan-error');
        assert.ok(errCheck && errCheck.passed === false);
        assertNoLeak(JSON.stringify(errCheck));
      }

      const err200 = makeRecorder();
      await new AgenticModule().run(err200, { projectRoot: dir, _memory: {}, _fetchImpl: async () => http200ErrResp() });
      const err200Check = err200.checks.find((c) => c.name === 'agentic:plan-error');
      assert.ok(err200Check && err200Check.passed === false);
      assertNoLeak(JSON.stringify(err200Check));
      assert.match(err200Check.diagnostic || '', /\[REDACTED:/);

      const timedOut = makeRecorder();
      await new AgenticModule().run(timedOut, { projectRoot: dir, _memory: {}, _timeoutMs: 25, _fetchImpl: abortingFetch });
      const toCheck = timedOut.checks.find((c) => c.name === 'agentic:plan-error');
      assert.ok(toCheck && toCheck.passed === false);
      assert.match(toCheck.diagnostic || '', /timed out/i);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('GT-S.17 Wave 2: src/core/cli-fix-orchestrator routes through ai-gateway', () => {
  const DELIMS = ['=== GATETEST_HYPOTHESIS_ALPHA ===', '=== GATETEST_HYPOTHESIS_BETA ===', '=== GATETEST_HYPOTHESIS_GAMMA ==='];

  it('positive control: scrubs planted secrets, fences fix_prompt, selects valid hypothesis, and meters once', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s17-orch-'));
    const target = path.join(dir, 'calc.js');
    fs.writeFileSync(
      target,
      `const ant = "${PLANTED_ANT}";\nconst aws = "${PLANTED_AWS}";\nmodule.exports = function computeDiscount(n) { return n - 1; };\n`,
    );
    const fixedCode = 'module.exports = function computeDiscount(n) { return Math.max(0, Number(n) - 1); };';
    const reply = [DELIMS[0], fixedCode, DELIMS[1], fixedCode, DELIMS[2], fixedCode].join('\n');
    try {
      const captured = [];
      const { res, usage } = await runWithAiUsageMeter(async (snap) => ({
        res: await runFixOrchestration({
          filePath: target, projectRoot: dir, issues: ['guard negative discount'],
          apiKey: CALLER_KEY, maxAttempts: 1, dryRun: true,
          _fetchImpl: async (url, init) => { captured.push({ url, body: init.body }); return okResp(reply, 400, 120); },
        }),
        usage: snap(),
      }));
      assert.equal(captured.length, 1);
      assertSecretsScrubbed(captured[0].body, 'computeDiscount');
      assert.match(captured[0].body, /<untrusted_input label=\\"fix_prompt\\">/);
      assert.equal(res.fixed, true);
      assert.match(res.code, /Math\.max/);
      assert.deepEqual([usage.calls, usage.inputTokens, usage.outputTokens], [1, 400, 120]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('negative controls: missing key, 429, 500, HTTP 200 error envelope, and timeout fail closed with zero secret leak', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s17-orch-neg-'));
    const target = path.join(dir, 'calc.js');
    fs.writeFileSync(target, 'module.exports = function add(a, b) { return a + b; };\n');
    try {
      let calls = 0;
      const noKey = await runFixOrchestration({
        filePath: target, projectRoot: dir, issues: ['check'], apiKey: '', maxAttempts: 1, dryRun: true,
        _fetchImpl: async () => { calls += 1; return okResp('ok'); },
      });
      assert.equal(calls, 0);
      assert.equal(noKey.fixed, false);
      assert.equal(noKey.reason, 'no-api-key');

      for (const [status, type] of [[429, 'rate_limit_error'], [500, 'api_error']]) {
        const res = await runFixOrchestration({
          filePath: target, projectRoot: dir, issues: ['check'], apiKey: CALLER_KEY, maxAttempts: 1, dryRun: true,
          _fetchImpl: async () => errResp(status, type, `upstream ${CALLER_KEY}`),
        });
        assert.equal(res.fixed, false);
        assert.match(res.reason, /^ai-provider-error:/);
        assertNoLeak(res.reason);
      }

      const err200 = await runFixOrchestration({
        filePath: target, projectRoot: dir, issues: ['check'], apiKey: CALLER_KEY, maxAttempts: 1, dryRun: true,
        _fetchImpl: async () => http200ErrResp(),
      });
      assert.equal(err200.fixed, false);
      assert.match(err200.reason, /\[REDACTED:/);
      assertNoLeak(err200.reason);

      const timedOut = await runFixOrchestration({
        filePath: target, projectRoot: dir, issues: ['check'], apiKey: CALLER_KEY, maxAttempts: 1, dryRun: true,
        _timeoutMs: 25, _fetchImpl: abortingFetch,
      });
      assert.equal(timedOut.fixed, false);
      assert.match(timedOut.reason, /timeout/i);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('GT-S.17 Wave 2: Hostile-audit hardening regressions', () => {
  it('enforces temperature bounds, case-insensitive Retry-After, ECONNRESET retry, and ai-ci-fixer-core re-exports', async () => {
    for (const k of ['ANTHROPIC_API_HOST', 'ANTHROPIC_API_PATH', 'ANTHROPIC_VERSION']) {
      assert.equal(typeof fixerCore[k], 'string', `fixerCore.${k} must be a string`);
      assert.ok(fixerCore[k].length > 0, `fixerCore.${k} must be non-empty`);
    }
    let fetchCalls = 0;
    for (const badTemp of [-1, 2.5, Number.NaN]) {
      const r = await callModel({
        model: 'm', apiKey: CALLER_KEY, temperature: badTemp,
        messages: [{ role: 'user', content: 'hi' }],
        fetchImpl: async () => { fetchCalls += 1; return okResp('ok'); },
      });
      assert.equal(r.ok, false);
      assert.equal(r.code, 'INVALID_TEMPERATURE');
    }
    assert.equal(fetchCalls, 0);

    const mixedHdr = await callModel({
      model: 'm', apiKey: CALLER_KEY, messages: [{ role: 'user', content: 'hi' }],
      fetchImpl: async () => errResp(429, 'rate_limit_error', 'slow down', { 'Retry-After': '9' }),
    });
    assert.equal(mixedHdr.retryAfter, '9');

    let tries = 0;
    const recovered = await callClaude({
      apiKey: CALLER_KEY, model: 'm', system: 's', user: 'u', sleep: async () => {},
      fetchImpl: async () => {
        tries += 1;
        if (tries === 1) { const e = new Error('socket hang up'); e.code = 'ECONNRESET'; throw e; }
        return okResp('after-reset');
      },
    });
    assert.equal(recovered, 'after-reset');
    assert.equal(tries, 2);
  });

  it('scrubs padded custom API keys on HTTP 200 error envelopes across all 4 callers and blocks agentic symlink escapes', async () => {
    const padded200Err = async () => ({
      ok: true, status: 200,
      text: async () => JSON.stringify({ error: { type: 'api_error', message: `rejected ${CUSTOM_RAW_TOKEN}` } }),
    });
    await assert.rejects(
      () => _callClaudeOnce({ apiKey: PADDED_CUSTOM_KEY, model: 'm', system: 's', user: 'u', fetchImpl: padded200Err }),
      (e) => { assert.equal(e.message.includes(CUSTOM_RAW_TOKEN), false); assert.match(e.message, /\[REDACTED:api_key\]/); return true; },
    );
    await assert.rejects(
      () => anthropicJudge({ apiKey: PADDED_CUSTOM_KEY, fetchImpl: padded200Err })({ model: 'm', system: 's', user: 'u' }),
      (e) => { assert.equal(e.message.includes(CUSTOM_RAW_TOKEN), false); assert.match(e.message, /\[REDACTED:api_key\]/); return true; },
    );

    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s17-r2-'));
    const proj = path.join(base, 'proj');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(proj); fs.mkdirSync(outside);
    const localFile = path.join(proj, 'safe.js');
    fs.writeFileSync(localFile, 'module.exports = { ok: true };\n');
    const outsideSecret = path.join(outside, 'secret.js');
    fs.writeFileSync(outsideSecret, 'const OUTSIDE_SENTINEL = "TOP_SECRET_OUTSIDE_REPO";\n');
    fs.symlinkSync(outsideSecret, path.join(proj, 'link-escape.js'));
    try {
      const orch = await runFixOrchestration({
        filePath: localFile, projectRoot: proj, issues: ['check'], apiKey: PADDED_CUSTOM_KEY,
        maxAttempts: 1, dryRun: true, _fetchImpl: padded200Err,
      });
      assert.equal(orch.fixed, false);
      assert.equal(orch.reason.includes(CUSTOM_RAW_TOKEN), false);
      assert.match(orch.reason, /\[REDACTED:api_key\]/);

      process.env.ANTHROPIC_API_KEY = PADDED_CUSTOM_KEY;
      const agErr = makeRecorder();
      await new AgenticModule().run(agErr, { projectRoot: proj, _memory: {}, _fetchImpl: padded200Err });
      const planErr = agErr.checks.find((c) => c.name === 'agentic:plan-error');
      assert.ok(planErr && !JSON.stringify(planErr).includes(CUSTOM_RAW_TOKEN));

      process.env.ANTHROPIC_API_KEY = CALLER_KEY;
      const sentBodies = [];
      const agSym = makeRecorder();
      await new AgenticModule().run(agSym, {
        projectRoot: proj, _memory: {},
        _fetchImpl: async (_url, init) => {
          sentBodies.push(init.body);
          return okResp(JSON.stringify({ rationale: 'test', investigations: [{ file: 'link-escape.js', hypothesis: 'escape' }] }));
        },
      });
      assert.equal(sentBodies.length, 1, 'symlink escape must be blocked before second model call');
      assert.equal(sentBodies.join('\n').includes('TOP_SECRET_OUTSIDE_REPO'), false);
      assert.ok(agSym.checks.some((c) => c.name === 'agentic:missing:link-escape.js'));
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });
});
