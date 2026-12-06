'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { redactText, redactObject, containsSecretShape } = require('../src/core/redact');
const { untrusted, buildPrompt, callModel } = require('../src/core/ai-gateway');
const { isExcludedDir } = require('../src/core/walk-excludes');

const ROOT = path.join(__dirname, '..');
const SCAN_TREES = ['src', 'lib', 'bin', 'scripts', 'website/app', 'packages', 'vscode-extension'];
const GATEWAY_AND_CONFIG = new Set(['src/core/ai-gateway.js', 'src/core/anthropic-config.js', 'website/app/lib/anthropic-config.js']);
// ADR-030 §4 shrink-only ratchet: exact legacy direct provider call sites on live tree.
const MAX_LEGACY_CALLERS = 22;
const LEGACY_DIRECT_PROVIDER_CALLERS = Object.freeze([
  'bin/gatetest-mcp.mjs', 'lib/ai-ci-fixer-claude.js', 'scripts/lib/judge/client.js',
  'src/core/bidirectional-test-gate.js', 'src/core/cli-fix-orchestrator.js',
  'src/modules/agentic.js', 'src/modules/ai-review.js',
  'src/modules/architecture-drift.js', 'src/modules/fake-fix-detector.js', 'src/modules/intent-verification.js',
  'src/modules/regression-predictor.js', 'vscode-extension/engine/engine-worker.js',
  'website/app/api/admin/health/route.ts', 'website/app/api/scan/fix/route.ts',
  'website/app/api/scan/guidance/route.ts', 'website/app/api/scan/server-fix/route.ts',
  'website/app/api/watches/tick/route.ts', 'website/app/lib/heal/diagnose.js',
  'website/app/lib/hn-reply-assistant/drafter.js', 'website/app/lib/scan-modules/ai.ts',
  'website/app/lib/secrets/liveness.js', 'website/app/lib/support/model.js',
]);
const DIRECT_CALL_PATTERNS = [
  /require\s*\(\s*['"][^'"]*anthropic-config(?:\.js)?['"]\s*\)/, /\bfrom\s+['"][^'"]*anthropic-config(?:\.js)?['"]/,
  /['"]anthropic-config\.js['"]/, /https?:\/\/(?:api\.anthropic\.com|api\.openai\.com|generativelanguage\.googleapis\.com)\b/,
  /['"]\/v1\/(?:messages|chat\/completions)['"]/, /['"]anthropic-version['"]\s*:/,
  /require\s*\(\s*['"](?:@anthropic-ai\/sdk|openai|@google\/generative-ai)['"]\s*\)/,
  /\bfrom\s+['"](?:@anthropic-ai\/sdk|openai|@google\/generative-ai)['"]/,
];

const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
  .replace(/^[ \t]*\/\/[^\n]*/gm, '').replace(/([^:\\'"])\/\/[^\n]*/g, '$1');
const hasDirectProviderCall = (src) => { const code = stripComments(src); return DIRECT_CALL_PATTERNS.some((re) => re.test(code)); };

function walkSources(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (!isExcludedDir(e.name)) walkSources(path.join(dir, e.name), out); }
    else if (/\.(?:[cm]?js|tsx?)$/.test(e.name)) out.push(path.join(dir, e.name));
  }
  return out;
}

const okResp = (text = 'ok') => ({ ok: true, status: 200, text: async () => JSON.stringify({ content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 5 } }) });

describe('GT-S.17 Control Pair 1: canonical redactor & outbound secret scrubbing', () => {
  it('redacts planted synthetic secrets before fetchImpl while keeping normal code intact', async () => {
    const synthAnt = ['sk', 'ant', 'api03', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('-');
    const synthAws = ['AK', 'IA', 'IOSFODNN7EXAM999'].join('');
    const synthPem = ['-----BEGIN', 'RSA PRIVATE', 'KEY-----\nMIIEowIBAAKCAQEAtestpayload\n-----END', 'RSA PRIVATE', 'KEY-----'].join(' ');
    const synthUrl = ['https://', 'alice', ':', 'superSecret99', '@db.example.com/app'].join('');
    const src = `const k = "${synthAnt}";\nconst aws = "${synthAws}";\nconst db = "${synthUrl}";\n/* ${synthPem} */\nfunction sum(a, b) { return a + b; }`;
    const captured = [];
    const res = await callModel({
      model: 'test-model', keySource: 'customer', apiKey: ['sk', 'ant', 'api03', 'CallerKey0123456789abcdefghij'].join('-'),
      system: buildPrompt(['Review safely: ', untrusted('meta', synthAws)]),
      messages: [{ role: 'user', content: untrusted('file', src) }],
      fetchImpl: async (url, init) => { captured.push({ url, body: init.body }); return okResp('done'); },
    });
    assert.equal(res.ok, true);
    assert.equal(captured.length, 1);
    for (const s of [synthAnt, synthAws, synthPem, synthUrl]) assert.equal(captured[0].body.includes(s), false);
    for (const tag of ['anthropic_key', 'aws_access_key', 'pem_private_key', 'url_credentials']) assert.ok(captured[0].body.includes(`[REDACTED:${tag}]`));
    assert.match(captured[0].body, /<untrusted_input label=\\"file\\">/);
    assert.ok(captured[0].body.includes('function sum(a, b) { return a + b; }'));

    const clean = 'function add(a, b) { return a + b; }';
    assert.equal(redactText(clean), clean);
    assert.equal(containsSecretShape(clean), false);
    assert.equal(containsSecretShape(synthAnt), true);
    const obj = { secret: synthAnt, normal: 42 };
    obj.self = obj;
    assert.deepEqual(redactObject(obj), { secret: '[REDACTED:anthropic_key]', normal: 42, self: '[Circular]' });
  });

  it('redacts secrets from thrown errors and rejects raw template interpolations', async () => {
    const leaked = ['sk', 'ant', 'api03', 'ThrownErrorLeak0123456789abcd'].join('-');
    const res = await callModel({
      model: 'm', apiKey: leaked, keySource: 'customer', messages: [{ role: 'user', content: 'hi' }],
      fetchImpl: async () => { throw new Error(`upstream failed for key ${leaked}`); },
    });
    assert.equal(res.ok, false);
    assert.equal(res.status, 'not_checked');
    assert.equal(res.reason.includes(leaked), false);
    assert.throws(() => buildPrompt`raw ${'unsafe'}`, TypeError);
  });
});

describe('GT-S.17 Control Pair 2: server-key metering and fail-closed gates', () => {
  it('refuses unmetered server-key & offline/no-key calls; allows metered server & BYOK calls', async () => {
    let calls = 0; let recorded = 0;
    const fakeFetch = async () => { calls += 1; return okResp('ok'); };
    const key = ['sk', 'ant', 'api03', 'ValidTestKey0123456789abcdef'].join('-');
    const msgs = [{ role: 'user', content: 'hi' }];

    assert.equal((await callModel({ model: 'm', apiKey: key, keySource: 'server', messages: msgs, fetchImpl: fakeFetch })).code, 'SERVER_KEY_UNMETERED');
    assert.equal((await callModel({ model: 'm', apiKey: key, keySource: 'server', meter: { check: async () => ({ allowed: false }) }, messages: msgs, fetchImpl: fakeFetch })).code, 'SERVER_KEY_UNMETERED');
    assert.equal(calls, 0);

    const metered = await callModel({ model: 'm', apiKey: key, keySource: 'server', meter: { check: async () => ({ allowed: true }), record: async () => { recorded += 1; } }, messages: msgs, fetchImpl: fakeFetch });
    assert.equal(metered.ok, true);
    assert.equal(recorded, 1);

    const byok = await callModel({ model: 'm', apiKey: key, keySource: 'customer', messages: msgs, fetchImpl: fakeFetch });
    assert.equal(byok.ok, true);
    assert.equal(calls, 2);

    assert.equal((await callModel({ model: 'm', keySource: 'customer', messages: msgs, fetchImpl: fakeFetch })).code, 'NO_API_KEY');
    const prevOffline = process.env.GATETEST_OFFLINE;
    process.env.GATETEST_OFFLINE = '1';
    try {
      assert.equal((await callModel({ model: 'm', apiKey: key, keySource: 'customer', messages: msgs, fetchImpl: fakeFetch })).code, 'OFFLINE');
    } finally {
      if (prevOffline === undefined) delete process.env.GATETEST_OFFLINE; else process.env.GATETEST_OFFLINE = prevOffline;
    }
    assert.equal(calls, 2);
  });
});

describe('GT-S.17 Control Pair 3: ADR-030 shrink-only direct-provider-call ratchet', () => {
  it('enforces exact legacy allow-list and catches planted direct provider calls', () => {
    assert.equal(hasDirectProviderCall("fetch('https://api.openai.com/v1/chat/completions')"), true);
    assert.equal(hasDirectProviderCall("const cfg = require('./anthropic-config');"), true);
    assert.equal(hasDirectProviderCall('// https://api.anthropic.com/v1/messages\nconst x = 1;'), false);

    const found = [];
    for (const tree of SCAN_TREES) {
      for (const file of walkSources(path.join(ROOT, tree))) {
        const rel = path.relative(ROOT, file).split(path.sep).join('/');
        if (!GATEWAY_AND_CONFIG.has(rel) && hasDirectProviderCall(fs.readFileSync(file, 'utf8'))) found.push(rel);
      }
    }
    found.sort();
    const allowSet = new Set(LEGACY_DIRECT_PROVIDER_CALLERS);
    assert.ok(LEGACY_DIRECT_PROVIDER_CALLERS.length <= MAX_LEGACY_CALLERS, 'ratchet ceiling exceeded');
    assert.deepEqual(found.filter((f) => !allowSet.has(f)), [], 'New direct provider call outside src/core/ai-gateway.js');
    assert.deepEqual(LEGACY_DIRECT_PROVIDER_CALLERS.filter((f) => !found.includes(f)), [], 'Shrink-only ratchet: remove migrated entries');
  });
});

describe('GT-S.17 Control Pair 4: production callers (ai-fix-engine & doctor) route through ai-gateway + redact', () => {
  it('aiFix redacts planted secrets before outbound gateway fetch and in returned errors, while passing clean code', async () => {
    const os = require('node:os');
    const { aiFix } = require('../src/core/ai-fix-engine');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s17-fix-'));
    const targetFile = path.join(tmpDir, 'sample.js');
    const plantedAnt = ['sk', 'ant', 'api03', 'PlantedFileKey0123456789abcdef'].join('-');
    const plantedDb = ['postgres://', 'svc', ':', 'TopSecretPass9', '@db.example.com/prod'].join('');
    const callerKey = ['sk', 'ant', 'api03', 'CallerGatewayKey0123456789abcd'].join('-');
    fs.writeFileSync(targetFile, `const k = "${plantedAnt}";\nconst d = "${plantedDb}";\nfunction safeAdd(a, b) { return a + b; }\n`, 'utf8');
    try {
      const captured = [];
      const okRes = await aiFix({
        filePath: targetFile,
        projectRoot: tmpDir,
        issueTitle: 'demo-check',
        issueMessage: `Fix issue near ${plantedAnt}`,
        lineNumber: 3,
        apiKey: callerKey,
        _fetchImpl: async (url, init) => {
          captured.push({ url, body: init.body });
          return okResp('const k = "[REDACTED:anthropic_key]";\nconst d = "postgres://[REDACTED:url_credentials]@db.example.com/prod";\nfunction safeAdd(a, b) { return Number(a) + Number(b); }');
        },
      });
      assert.equal(captured.length, 1);
      assert.equal(captured[0].body.includes(plantedAnt), false);
      assert.equal(captured[0].body.includes(plantedDb), false);
      assert.ok(captured[0].body.includes('[REDACTED:anthropic_key]'));
      assert.ok(captured[0].body.includes('[REDACTED:url_credentials]'));
      assert.ok(captured[0].body.includes('function safeAdd(a, b)'));
      assert.equal(typeof okRes.fixed, 'boolean');

      const errRes = await aiFix({
        filePath: targetFile,
        projectRoot: tmpDir,
        issueTitle: 'demo-check',
        issueMessage: 'check',
        lineNumber: 3,
        apiKey: callerKey,
        _fetchImpl: async () => { throw new Error(`gateway failure with ${callerKey}`); },
      });
      assert.equal(errRes.fixed, false);
      assert.equal(errRes.description.includes(callerKey), false);
      assert.ok(errRes.description.includes('[REDACTED:'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('doctor.probeAnthropic routes through ai-gateway and scrubs secrets from network failures', async () => {
    const { probeAnthropic } = require('../src/core/doctor');
    const key = ['sk', 'ant', 'api03', 'DoctorProbeKey0123456789abcdef'].join('-');
    const ok = await probeAnthropic(key, 5000, { fetchImpl: async () => okResp('hi') });
    assert.equal(ok.ok, true);
    const rej = await probeAnthropic(key, 5000, { fetchImpl: async () => ({ ok: false, status: 401, text: async () => `bad key ${key}` }) });
    assert.equal(rej.ok, false);
    assert.match(rej.reason, /401/);
    assert.equal(rej.reason.includes(key), false);
    const err = await probeAnthropic(key, 5000, { fetchImpl: async () => { throw new Error(`socket err for ${key}`); } });
    assert.equal(err.ok, false);
    assert.equal(err.reason.includes(key), false);
  });
});
