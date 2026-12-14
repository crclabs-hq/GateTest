'use strict';

/**
 * GT-S.0 — Wire `website/app/lib/anthropic-error.js` across hosted AI customer
 * paths (`scan-modules/ai.ts`, `api/scan/guidance/route.ts`, `heal/diagnose.js`,
 * `support/model.js`), harden `raw` snippet redaction via canonical
 * `src/core/redact.js`, and fix the Three-State Honesty bug in `scan-modules/ai.ts`
 * (provider non-200 errors must emit `skipped` / `issues: 0`, never a fake finding).
 *
 * Transport: REAL local loopback `http.createServer` over TCP sockets (no fake
 * `fetch` or `EventEmitter` mocks).
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { allowServerSpend } = require('./helpers/server-ceiling');
const http = require('node:http');
const https = require('node:https');
// Pre-load guarded-fetch before any globalThis.fetch loopback routing so NATIVE_FETCH captures real fetch.
require('../src/core/guarded-fetch');

const {
  KIND_KEY_INVALID,
  KIND_OUT_OF_CREDIT,
  KIND_RATE_LIMITED,
  KIND_OVERLOADED,
  KIND_DOWN,
  classifyAnthropicError,
  formatAnthropicError,
} = require('../website/app/lib/anthropic-error');
const { apiUrl: anthropicApiUrl } = require('../website/app/lib/anthropic-config');
const { customerReason } = require('../website/app/lib/not-checked-copy');
const diagnose = require('../website/app/lib/heal/diagnose');
const supportModel = require('../website/app/lib/support/model');
const { loadRoute } = require('./helpers/route-harness');

const SYNTHETIC_KEY = ['sk-ant-api03-', 'A9b8C7d6E5f4G3h2J1k0M9n8P7'].join('');
const ERROR_CASES = [
  { status: 401, kind: KIND_KEY_INVALID, match: /invalid or revoked/i },
  { status: 402, kind: KIND_OUT_OF_CREDIT, match: /credit balance exhausted/i },
  { status: 429, kind: KIND_RATE_LIMITED, match: /rate limit/i },
  { status: 529, kind: KIND_OVERLOADED, match: /overloaded/i },
  { status: 503, kind: KIND_DOWN, match: /temporarily down|5xx/i },
];

let server;
let port;
let nextHandler;
let requestCount = 0;

function setResponse(status, bodyObj) {
  const payload = typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj);
  nextHandler = (_req, res) => {
    requestCount += 1;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(payload);
  };
}

function loopbackFetch(url, init) {
  assert.equal(url, anthropicApiUrl('/v1/messages'), 'must target configured Anthropic API URL');
  return globalThis.fetch(`http://127.0.0.1:${port}/v1/messages`, init);
}

before(async () => {
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => nextHandler(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
});

describe('anthropic-error redaction hardening', () => {
  it('redacts embedded Anthropic keys and Bearer credentials in raw snippets via src/core/redact.js', () => {
    const leaky = JSON.stringify({
      type: 'error',
      error: { message: `Invalid key ${SYNTHETIC_KEY} Authorization: Bearer tok_supersecretvalue1234567890` },
    });
    const c = classifyAnthropicError(401, leaky);
    assert.equal(c.kind, KIND_KEY_INVALID);
    assert.ok(c.raw.includes('[REDACTED:anthropic_key]'), `expected redacted key, got: ${c.raw}`);
    assert.ok(!c.raw.includes(SYNTHETIC_KEY), 'raw snippet must never leak Anthropic key');
    assert.ok(!c.raw.includes('tok_supersecretvalue1234567890'), 'raw snippet must never leak bearer token');
    assert.ok(c.raw.length <= 200);
  });

  it('handles object bodies (including circular objects), Error instances, and >220-char credit-balance bodies cleanly', () => {
    const obj = { error: { message: `credit_balance_too_low for ${SYNTHETIC_KEY}` } };
    const c = classifyAnthropicError(400, obj);
    assert.equal(c.kind, KIND_OUT_OF_CREDIT);
    assert.ok(!c.raw.includes(SYNTHETIC_KEY));
    const circular = {};
    circular.self = circular;
    assert.equal(classifyAnthropicError(503, circular).kind, KIND_DOWN);

    const errClass = classifyAnthropicError(500, new Error(`boom ${SYNTHETIC_KEY}`));
    assert.equal(errClass.kind, KIND_DOWN);
    assert.ok(errClass.raw.includes('boom'), `expected Error message in raw, got: ${errClass.raw}`);
    assert.ok(errClass.raw.includes('[REDACTED:anthropic_key]'));
    assert.ok(!errClass.raw.includes(SYNTHETIC_KEY));

    const lateCredit = `${'x'.repeat(230)} Your credit balance is too low to access the API`;
    const lateClass = classifyAnthropicError(400, lateCredit);
    assert.equal(lateClass.kind, KIND_OUT_OF_CREDIT);
    assert.ok(lateClass.raw.length <= 200);
  });
});

describe('hosted AI callers over real loopback HTTP server', () => {
  const realHttpsRequest = https.request;
  let savedKey;
  let savedBudget;
  let restoreCeiling;

  beforeEach(() => {
    requestCount = 0;
    savedKey = process.env.ANTHROPIC_API_KEY;
    savedBudget = process.env.GATETEST_DAILY_API_BUDGET_USD;
    process.env.ANTHROPIC_API_KEY = SYNTHETIC_KEY;
    restoreCeiling = allowServerSpend();
    https.request = (opts, cb) => http.request({ ...opts, host: '127.0.0.1', hostname: '127.0.0.1', port }, cb);
  });

  afterEach(() => {
    restoreCeiling();
    https.request = realHttpsRequest;
    if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = savedKey;
    if (savedBudget === undefined) delete process.env.GATETEST_DAILY_API_BUDGET_USD; else process.env.GATETEST_DAILY_API_BUDGET_USD = savedBudget;
  });

  it('scan-modules/ai.ts: non-200 errors emit honest skipped/NOT CHECKED (issues: 0, checks: 0) with classified message & zero secret leak; 200 finds bugs', async (t) => {
    const { aiReview } = loadRoute('website/app/lib/scan-modules/ai.ts', {});
    const ctx = { owner: 'o', repo: 'r', files: ['src/api/a.js'], fileContents: [{ path: 'src/api/a.js', content: 'export const x = 1;\n' }] };
    const realFetch = globalThis.fetch;
    const savedBaseUrl = process.env.ANTHROPIC_BASE_URL;
    t.after(() => {
      globalThis.fetch = realFetch;
      if (savedBaseUrl === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = savedBaseUrl;
    });
    process.env.ANTHROPIC_BASE_URL = 'https://93.184.216.34';
    globalThis.fetch = (_url, init) => realFetch(`http://127.0.0.1:${port}/v1/messages`, init);

    for (const { status, kind, match } of ERROR_CASES) {
      setResponse(status, { error: { message: `upstream failure using ${SYNTHETIC_KEY}` } });
      const out = await aiReview(ctx);
      assert.equal(out.checks, 0, `HTTP ${status}: must not count as checked`);
      assert.equal(out.issues, 0, `HTTP ${status}: provider outage must NEVER count as a customer code issue`);
      assert.deepEqual(out.details, []);
      assert.match(out.skipped, new RegExp(`^AI review not checked \\(${kind}, HTTP ${status}\\): `));
      assert.match(out.skipped, match);
      assert.ok(!JSON.stringify(out).includes(SYNTHETIC_KEY), `HTTP ${status}: secret leaked`);
      assert.equal(customerReason(out.skipped), 'AI review was not available on this scan');
    }
    assert.ok(requestCount >= ERROR_CASES.length, 'real TCP loopback server must have served requests');

    // Positive control: 200 with a real finding
    setResponse(200, {
      usage: { input_tokens: 100, output_tokens: 40 },
      content: [{ type: 'text', text: JSON.stringify([{ file: 'src/api/a.js', severity: 'high', issue: 'Unchecked null dereference', line: 1 }]) }],
    });
    const ok = await aiReview(ctx);
    assert.equal(ok.skipped, undefined);
    assert.equal(ok.checks, 1);
    assert.equal(ok.issues, 1);
    assert.match(ok.details[0], /Unchecked null dereference/);
  });

  it('api/scan/guidance/route.ts: admin callers get classified providerError & aiGenerated=0 on outages/fallbacks; non-admin customer/MCP callers stay strictly vendor-neutral', async (t) => {
    const realFetch = globalThis.fetch;
    const savedBaseUrl = process.env.ANTHROPIC_BASE_URL;
    t.after(() => {
      globalThis.fetch = realFetch;
      if (savedBaseUrl === undefined) delete process.env.ANTHROPIC_BASE_URL; else process.env.ANTHROPIC_BASE_URL = savedBaseUrl;
    });
    process.env.ANTHROPIC_BASE_URL = 'https://93.184.216.34';
    globalThis.fetch = (_url, init) => realFetch(`http://127.0.0.1:${port}/v1/messages`, init);
    const baseMocks = {
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      '@/app/lib/server-spend-guard': { checkServerSpend: async () => ({ allowed: true }), recordServerSpend: async () => ({ recorded: true }) },
      '@/app/lib/db': { getDb: () => null },
    };
    const { POST: adminPOST } = loadRoute('website/app/api/scan/guidance/route.ts', {
      ...baseMocks,
      '@/app/lib/admin-auth-origin': { isAdminRequestSameOriginAsync: async () => true },
    });
    const req = () => ({ json: async () => ({ issues: [{ module: 'security', detail: 'unmatched custom edge case' }] }), headers: new Headers(), url: 'http://localhost/api/scan/guidance' });

    for (const { status, kind, match } of ERROR_CASES) {
      setResponse(status, { error: { message: `upstream failure ${SYNTHETIC_KEY}` } });
      const res = await adminPOST(req());
      const body = await res.json();
      assert.equal(body.aiGenerated, 0, `HTTP ${status}: outage must not count as aiGenerated`);
      assert.equal(body.guidance[0].title, 'AI guidance unavailable');
      assert.match(body.guidance[0].why, match);
      assert.deepEqual(body.guidance[0].providerError, {
        kind,
        status,
        message: formatAnthropicError(classifyAnthropicError(status, '')),
      });
      assert.ok(!JSON.stringify(body).includes(SYNTHETIC_KEY), `HTTP ${status}: secret leaked`);
    }

    // Non-admin control: signed-in customer & hosted MCP callers must NEVER see vendor names, console/status URLs, ANTHROPIC_API_KEY, or credit balance copy
    const VENDOR_LEAK_RE = /anthropic|claude|console\.anthropic|status\.anthropic|ANTHROPIC_API_KEY|credit balance/i;
    const { POST: customerPOST } = loadRoute('website/app/api/scan/guidance/route.ts', {
      ...baseMocks,
      '@/app/lib/admin-auth-origin': { isAdminRequestSameOriginAsync: async () => false },
      '@/app/lib/verified-account': { accountFromToken: () => ({ state: 'verified', email: 'cust@example.com' }) },
      '@/app/lib/password-auth-http': { csrfOk: () => true },
    });
    const { POST: mcpPOST } = loadRoute('website/app/api/scan/guidance/route.ts', {
      ...baseMocks,
      '@/app/lib/admin-auth-origin': { isAdminRequestSameOriginAsync: async () => false },
      '@/app/lib/verified-account': { accountFromToken: () => ({ state: 'none' }) },
      '@/app/lib/mcp-fix-entitlement': { verifyMcpFixEntitlement: async () => ({ state: 'active', customerEmail: 'mcp@example.com', subscriptionId: 'sub_1' }) },
    });
    for (const [label, handler] of [['customer', customerPOST], ['mcp', mcpPOST]]) {
      for (const status of [401, 402, 429, 529, 503]) {
        setResponse(status, { error: { message: `credit balance low ${SYNTHETIC_KEY}` } });
        const res = await handler(req());
        const body = await res.json();
        const serialized = JSON.stringify(body);
        assert.equal(body.aiGenerated, 0, `${label} HTTP ${status}: aiGenerated must be 0`);
        assert.equal(body.guidance[0].title, 'AI guidance unavailable');
        assert.equal(body.guidance[0].providerError, undefined, `${label} HTTP ${status}: must not expose providerError`);
        assert.doesNotMatch(serialized, VENDOR_LEAK_RE, `${label} HTTP ${status}: leaked vendor/internal text: ${serialized}`);
        assert.ok(!serialized.includes(SYNTHETIC_KEY), `${label} HTTP ${status}: secret leaked`);
      }
    }

    // Fallback honesty: malformed 200 JSON (catch branch) must report aiGenerated=0
    setResponse(200, { usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: 'text', text: 'not json at all' }] });
    const fallbackBody = await (await customerPOST(req())).json();
    assert.equal(fallbackBody.aiGenerated, 0, 'caught parse fallback must not count as aiGenerated');

    // Positive control: 200 returns AI-generated guidance
    setResponse(200, {
      usage: { input_tokens: 50, output_tokens: 25 },
      content: [{ type: 'text', text: JSON.stringify({ title: 'Fix null check', why: 'Prevents crash', steps: ['Add guard'] }) }],
    });
    const okRes = await customerPOST(req());
    const okBody = await okRes.json();
    assert.equal(okBody.aiGenerated, 1);
    assert.equal(okBody.guidance[0].title, 'Fix null check');
    assert.equal(okBody.guidance[0].providerError, undefined);
  });

  it('heal/diagnose.js: classifies 401/402/429/529/503 with HTTP status + actionable reason & zero secret leak; 200 parses diagnosis', async () => {
    const target = { errorType: 'TypeError', message: 'boom', culprit: 'x', file: 'a.js', lineno: 1, functionName: 'f', frames: [] };
    const env = { ANTHROPIC_API_KEY: SYNTHETIC_KEY };

    for (const { status, kind, match } of ERROR_CASES) {
      setResponse(status, { error: { message: `bad ${SYNTHETIC_KEY}` } });
      const out = await diagnose.diagnoseWithClaude(target, { fetch: loopbackFetch, env });
      assert.equal(out.ok, false);
      assert.equal(out.errorKind, kind);
      assert.equal(out.status, status);
      assert.match(out.reason, new RegExp(`HTTP ${status}`));
      assert.match(out.reason, match);
      assert.ok(!JSON.stringify(out).includes(SYNTHETIC_KEY));
    }

    setResponse(200, {
      usage: { input_tokens: 20, output_tokens: 30 },
      content: [{ type: 'text', text: 'DIAGNOSIS: Missing guard.\nPATCH:\n```diff\n--- a/a.js\n+++ b/a.js\n@@ -1,1 +1,1 @@\n-x\n+y\n```\nCONFIDENCE: HIGH' }],
    });
    const ok = await diagnose.diagnoseWithClaude(target, { fetch: loopbackFetch, env });
    assert.equal(ok.ok, true);
    assert.equal(ok.diagnosis, 'Missing guard.');
    assert.equal(ok.confidence, 'HIGH');
  });

  it('support/model.js: classifies 401/402/429/529/503 with redacted raw snippet & zero secret leak; 200 returns structured choice', async () => {
    const built = supportModel.buildRequest('answer', { question: 'How much is a Quick Scan?' });

    for (const { status, kind, match } of ERROR_CASES) {
      setResponse(status, { error: { message: `denied ${SYNTHETIC_KEY}` } });
      const out = await supportModel.send(built, { fetch: loopbackFetch, apiKey: SYNTHETIC_KEY });
      assert.equal(out.ok, false);
      assert.equal(out.outcome, 'http_error');
      assert.equal(out.status, status);
      assert.equal(out.errorKind, kind);
      assert.match(out.errorMessage, match);
      assert.ok(out.classified.raw.includes('[REDACTED:anthropic_key]'));
      assert.ok(!out.classified.raw.includes(SYNTHETIC_KEY));
      assert.ok(!out.errorMessage.includes(SYNTHETIC_KEY));
    }

    setResponse(200, {
      stop_reason: 'end_turn',
      content: [{ type: 'text', text: JSON.stringify({ intent: 'answer', fact_ids: ['price.quick'], confidence: 'high' }) }],
      usage: { input_tokens: 10, output_tokens: 15 },
    });
    const ok = await supportModel.send(built, { fetch: loopbackFetch, apiKey: SYNTHETIC_KEY });
    assert.equal(ok.ok, true);
    assert.equal(supportModel.parseResponse(ok.response).ok, true);
  });
});
