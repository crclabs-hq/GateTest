'use strict';

/**
 * GT-F.148 Part 3 — Bounded JSON request body hardening (HTTP 413) across
 * 9 scan, recipe, and control Next.js API routes via canonical `readJsonBody`.
 *
 * Proves:
 *   1. Static AST verification (`src/core/unbounded-request-body.js`): all 9
 *      routes parse cleanly with 0 findings; negative-control fixture fires 1.
 *   2. Runtime HTTP 413 enforcement on ALL 9 real routes for:
 *      (a) oversized Content-Length header,
 *      (b) chunked ReadableStream with absent Content-Length,
 *      (c) lying small Content-Length: 5 with oversized ReadableStream + early
 *          stream cancellation before draining trailing chunks.
 *   3. Exact contract preservation: malformed JSON error shapes, auth/limiter
 *      ordering (control action route), and realistic valid-payload controls
 *      (including ~47 KiB max web-scan-auth and ~360 KiB recipe payloads).
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { analyzeUnboundedRequestBody } = require('../src/core/unbounded-request-body');
const { loadTsRoute, ROOT } = require('./helpers/load-ts-route');
const { loadControl, makeFakeSql, SAME, KEY } = require('./control-harness');

const ROUTES = [
  'website/app/api/integrations/ai-generators/route.ts',
  'website/app/api/recipes/route.ts',
  'website/app/api/scan/ci-fix/route.ts',
  'website/app/api/scan/fleet/route.ts',
  'website/app/api/scan/guidance/route.ts',
  'website/app/api/scan/preview/route.ts',
  'website/app/api/web/scan/stream/route.ts',
  'website/app/api/wp/scan/stream/route.ts',
  'website/app/api/control/actions/[name]/route.ts',
];

const nextServer = {
  NextRequest: class {},
  NextResponse: {
    json: (body, init = {}) => new Response(JSON.stringify(body), {
      status: init.status || 200,
      headers: { 'content-type': 'application/json', ...(init.headers || {}) },
    }),
  },
};

const CHUNK_64K = new Uint8Array(64 * 1024).fill(0x61); // 'a'
const CHUNK_8K = new Uint8Array(8 * 1024).fill(0x61);
const ENC = new TextEncoder();

function makeOversizedStream(maxBytes, headers = {}) {
  const chunk = maxBytes >= 256 * 1024 ? CHUNK_64K : CHUNK_8K;
  const needed = Math.ceil(maxBytes / chunk.byteLength) + 1;
  const totalChunks = needed + 8;
  const state = { chunksRead: 0, totalChunks, cancelled: false };
  const body = new ReadableStream({
    pull(controller) {
      if (state.chunksRead === 0) {
        state.chunksRead += 1;
        controller.enqueue(ENC.encode('{"x":"'));
        return;
      }
      if (state.chunksRead < totalChunks) {
        state.chunksRead += 1;
        controller.enqueue(chunk);
        return;
      }
      controller.enqueue(ENC.encode('"}'));
      controller.close();
    },
    cancel() { state.cancelled = true; },
  });
  const req = {
    method: 'POST',
    url: 'https://example.test/api/test',
    headers: new Headers({ 'content-type': 'application/json', ...headers }),
    cookies: { get: () => undefined },
    body,
    json: async () => { throw new Error('req.json() must not be called when stream is present'); },
  };
  return { req, state };
}

function makeTextStreamReq(text, headers = {}, extra = {}) {
  const bytes = ENC.encode(text);
  const body = new ReadableStream({
    start(controller) { controller.enqueue(bytes); controller.close(); },
  });
  return {
    method: 'POST',
    url: 'https://example.test/api/test',
    headers: new Headers({ 'content-type': 'application/json', ...headers }),
    cookies: { get: () => undefined },
    body,
    ...extra,
  };
}

function makeDeclaredOversizeReq(maxBytes, headers = {}) {
  let touched = false;
  const body = new ReadableStream(
    { pull(c) { touched = true; c.close(); } },
    { highWaterMark: 0 },
  );
  const origGetReader = body.getReader.bind(body);
  body.getReader = (...args) => { touched = true; return origGetReader(...args); };
  return {
    req: {
      method: 'POST',
      url: 'https://example.test/api/test',
      headers: new Headers({ 'content-type': 'application/json', 'content-length': String(maxBytes + 1), ...headers }),
      cookies: { get: () => undefined },
      body,
      json: async () => { touched = true; return {}; },
    },
    wasTouched: () => touched,
  };
}

async function readRes(res) {
  if (res && typeof res.json === 'function') {
    return { status: res.status, headers: res.headers, body: await res.json() };
  }
  return { status: res.status, headers: res.headers || {}, body: res.body };
}

describe('GT-F.148 Part 3: static AST verification on all 9 routes', () => {
  it('all 9 routes parse cleanly with 0 security:unbounded-request-body findings', () => {
    for (const rel of ROUTES) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      const res = analyzeUnboundedRequestBody(src, { filePath: rel });
      assert.equal(res.checked, true, `${rel} must parse cleanly (got ${res.reason})`);
      assert.equal(res.unparsed, false, `${rel} must not be unparsed`);
      assert.equal(res.status, 'clean', `${rel}: ${JSON.stringify(res.findings)}`);
      assert.equal(res.findings.length, 0, `${rel} must have 0 findings`);
    }
  });

  it('negative control: uncapped POST req.json() fixture produces 1 finding', () => {
    const vulnerable = [
      'import { NextRequest, NextResponse } from "next/server";',
      'export async function POST(req: NextRequest) {',
      '  const body = await req.json();',
      '  return NextResponse.json({ ok: true, body });',
      '}',
    ].join('\n');
    const res = analyzeUnboundedRequestBody(vulnerable, { filePath: 'website/app/api/negative-control/route.ts' });
    assert.equal(res.checked, true);
    assert.equal(res.status, 'found');
    assert.equal(res.findings.length, 1);
    assert.equal(res.findings[0].ruleId, 'security:unbounded-request-body');
  });
});

describe('GT-F.148 Part 3: runtime HTTP 413 enforcement & valid-payload controls', () => {
  const savedEnv = {};
  const ENV_KEYS = ['GATETEST_ADMIN_PASSWORD', 'GATETEST_RECIPE_STORE_TOKEN', 'CRON_SECRET', 'GITHUB_TOKEN', 'GATETEST_GITHUB_TOKEN', 'CONTROL_AUDIT_KEY'];
  let realFetch;

  beforeEach(() => {
    for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
    process.env.GATETEST_ADMIN_PASSWORD = 'admin-test-password';
    process.env.GATETEST_RECIPE_STORE_TOKEN = 'recipe-test-token';
    process.env.CRON_SECRET = 'cron-test-secret';
    process.env.CONTROL_AUDIT_KEY = KEY;
    realFetch = global.fetch;
  });

  afterEach(() => {
    global.fetch = realFetch;
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
    }
  });

  async function assertBounded413(label, maxBytes, call, headers = {}) {
    // 1. Oversized Content-Length header -> 413 without reading stream
    const declared = makeDeclaredOversizeReq(maxBytes, headers);
    const r1 = await readRes(await call(declared.req));
    assert.equal(r1.status, 413, `${label}: oversized Content-Length must return 413`);
    assert.equal(declared.wasTouched(), false, `${label}: stream must not be read when Content-Length exceeds cap`);

    // 2. Absent Content-Length chunked ReadableStream -> 413 + early cancel
    const chunked = makeOversizedStream(maxBytes, headers);
    const r2 = await readRes(await call(chunked.req));
    assert.equal(r2.status, 413, `${label}: chunked stream > cap must return 413`);
    assert.equal(chunked.state.cancelled, true, `${label}: chunked stream must cancel on cap breach`);
    assert.ok(chunked.state.chunksRead < chunked.state.totalChunks, `${label}: chunked stream must stop before draining`);

    // 3. Lying small Content-Length: 5 + oversized ReadableStream -> 413 + early cancel
    const lying = makeOversizedStream(maxBytes, { 'content-length': '5', ...headers });
    const r3 = await readRes(await call(lying.req));
    assert.equal(r3.status, 413, `${label}: lying Content-Length must return 413`);
    assert.equal(lying.state.cancelled, true, `${label}: lying stream must cancel on cap breach`);
    assert.ok(lying.state.chunksRead < lying.state.totalChunks, `${label}: lying stream must stop before draining`);
  }

  it('1. POST /api/integrations/ai-generators (4 MiB cap)', async () => {
    const mod = loadTsRoute('app/api/integrations/ai-generators/route.ts', {
      'next/server': nextServer,
      '@/app/lib/site-url': { badgeUrl: () => 'https://badge.test', siteUrl: (p) => `https://site.test${p}` },
      '@/app/lib/scan-modules': { runTier: async () => ({ modules: [] }) },
      '@/app/lib/api-key': { authenticateApiKey: async () => ({ ok: false, status: 401, error: 'nope' }) },
      '@/app/lib/server-spend-guard': { withPaidRun: async (_p, fn) => fn() },
    });
    await assertBounded413('ai-generators', 4 * 1024 * 1024, (r) => mod.POST(r));
    const bad = await readRes(await mod.POST(makeTextStreamReq('{bad')));
    assert.deepEqual([bad.status, bad.body], [400, { ok: false, error: 'Invalid JSON body' }]);
    const ok = await readRes(await mod.POST(makeTextStreamReq(JSON.stringify({
      generator: 'cursor', apiKey: 'admin-test-password',
      files: [{ path: 'src/app.ts', content: 'export const ok = 1;\n'.repeat(100) }],
    }))));
    assert.equal(ok.status, 200);
    assert.equal(ok.body.ok, true);
    assert.equal(ok.body.filesScanned, 1);
  });

  it('2. PUT /api/recipes (2 MiB cap, accommodates >1 MiB UTF-8 CJK 2x 200k content fields)', async () => {
    const recorded = [];
    const mod = loadTsRoute('app/api/recipes/route.ts', {
      'next/server': nextServer,
      '@/app/lib/fix-recipe-store': { recordRecipe: async (o) => { recorded.push(o); }, getRecipeStats: async () => ({}) },
      '@/app/lib/db': { getDb: () => async () => [] },
      '@/app/lib/migrate/require-schema': { requireSchema: async () => ({ ok: true }) },
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
    });
    const auth = { authorization: 'Bearer recipe-test-token' };
    await assertBounded413('recipes', 2 * 1024 * 1024, (r) => mod.PUT(r), auth);
    const bad = await readRes(await mod.PUT(makeTextStreamReq('{bad', auth)));
    assert.deepEqual([bad.status, bad.body], [400, { ok: false, reason: 'invalid-json' }]);
    const utf8Valid = JSON.stringify({
      module: 'ssrf', findingType: 'tainted-url', filePath: 'src/fetch.ts',
      beforeContent: '中'.repeat(200_000), afterContent: '文'.repeat(200_000),
    });
    assert.ok(Buffer.byteLength(utf8Valid) > 1024 * 1024 && Buffer.byteLength(utf8Valid) < 2 * 1024 * 1024);
    const ok = await readRes(await mod.PUT(makeTextStreamReq(utf8Valid, auth)));
    assert.deepEqual([ok.status, ok.body], [200, { ok: true, action: 'recorded' }]);
    assert.equal(recorded.length, 1);
  });

  it('3. POST /api/scan/ci-fix (32 KiB cap)', async () => {
    const mod = loadTsRoute('app/api/scan/ci-fix/route.ts', {
      'next/server': nextServer,
      '../../../lib/audit-log-store': { recordEventIfConfigured: async () => null },
    });
    const auth = { authorization: 'Bearer cron-test-secret' };
    await assertBounded413('ci-fix', 32 * 1024, (r) => mod.POST(r), auth);
    const bad = await readRes(await mod.POST(makeTextStreamReq('{bad', auth)));
    assert.deepEqual([bad.status, bad.body], [400, { error: 'invalid JSON body' }]);
    const ok = await readRes(await mod.POST(makeTextStreamReq(JSON.stringify({
      repository: 'cust/repo', runId: 42, headSha: 'a'.repeat(40), headBranch: 'main', workflowName: 'CI',
    }), auth)));
    assert.equal(ok.status, 503, 'valid body passes parsing and reaches operator-token check');
    assert.equal(ok.body.status, 'not_checked');
  });

  it('4. POST /api/scan/fleet (16 KiB cap)', async () => {
    global.fetch = async (url) => {
      if (String(url).startsWith('https://api.github.com/')) return new Response(JSON.stringify([]), { status: 200 });
      return new Response(JSON.stringify({ modules: [], totalIssues: 0 }), { status: 200 });
    };
    const mod = loadTsRoute('app/api/scan/fleet/route.ts', {
      'next/server': nextServer,
      '@/app/lib/site-url': { SITE_URL: 'https://site.test' },
      '@/app/lib/admin-auth-origin': { isAdminRequestSameOriginAsync: async () => true },
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      '@/app/lib/db': { getDb: () => { throw new Error('no db'); } },
      '@/app/lib/control/stores/estate': { recordRun: async () => ({}), upsertFindings: async () => ({}), findingKey: () => 'k' },
    });
    await assertBounded413('fleet', 16 * 1024, (r) => mod.POST(r));
    const bad = await readRes(await mod.POST(makeTextStreamReq('{bad')));
    assert.deepEqual([bad.status, bad.body], [400, { error: 'Invalid request' }]);
    const ok = await readRes(await mod.POST(makeTextStreamReq(JSON.stringify({ org: 'acme-org', tier: 'quick' }))));
    assert.equal(ok.status, 200);
    assert.equal(ok.body.org, 'acme-org');
  });

  it('5. POST /api/scan/guidance (1 MiB cap, accommodates 50x 2 KiB issues)', async () => {
    const mod = loadTsRoute('app/api/scan/guidance/route.ts', {
      'next/server': nextServer,
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      '../../../lib/github-app': { httpsJsonRequest: async () => ({ status: 500, data: {} }) },
      '@/app/lib/admin-auth-origin': { isAdminRequestSameOriginAsync: async () => true },
      '@/app/lib/customer-session': { CUSTOMER_COOKIE_NAME: 'gt_sess' },
      '@/app/lib/verified-account': { accountFromToken: () => ({ state: 'none' }) },
      '@/app/lib/password-auth-http': { csrfOk: () => false },
      '@/app/lib/db': { getDb: () => null },
    });
    await assertBounded413('guidance', 1024 * 1024, (r) => mod.POST(r));
    const bad = await readRes(await mod.POST(makeTextStreamReq('{bad')));
    assert.deepEqual([bad.status, bad.body], [400, { error: 'Invalid request', code: 'invalid_request' }]);
    const issues = Array.from({ length: 50 }, (_, i) => ({
      module: 'license', detail: `missing license #${i} ${'x'.repeat(1800)}`,
    }));
    const ok = await readRes(await mod.POST(makeTextStreamReq(JSON.stringify({ issues }))));
    assert.equal(ok.status, 200);
    assert.equal(ok.body.total, 50);
    assert.equal(ok.body.matchedPatterns, 50);
  });

  it('6. POST /api/scan/preview (16 KiB cap)', async () => {
    const mod = loadTsRoute('app/api/scan/preview/route.ts', {
      'next/server': nextServer,
      '@/app/lib/scan-modules': {},
      '@/app/lib/scan-engine-dispatch': {
        runEngineForTier: async () => ({ engineUsed: 'cli', modules: [{ name: 'syntax', status: 'passed', issues: 0, checks: [] }] }),
        hostedModulesForTier: () => ['syntax'],
      },
      '@/app/lib/gluecron-client': { // retired-ok: literal compatibility module specifier
        loadRepoFiles: async () => ({ paths: ['index.js'], fileContents: [{ path: 'index.js', content: 'const a = 1;' }], readCoverage: null }),
        withoutServerCredential: async (_h, _t, fn) => fn(),
        gatePublicMerjaxRepo: async () => ({ state: 'public', ref: 'HEAD' }),
        isGitHostReadError: () => false,
      },
      '@/app/lib/preview-finding': { freeSuiteResultFindings: () => [] },
      '@/app/lib/site-url': { SUPPORT_EMAIL: 'support@example.test' },
      '@/app/lib/free-suite-limit': {
        createFreeSuiteGuard: () => async () => ({ allowed: true, headers: {} }),
        freeSuiteLimitWords: () => '3/min',
        FREE_SUITE_RATE_LIMIT_MS: 60_000,
      },
    });
    await assertBounded413('preview', 16 * 1024, (r) => mod.POST(r));
    const bad = await readRes(await mod.POST(makeTextStreamReq('{bad')));
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'invalid_request');
    const ok = await readRes(await mod.POST(makeTextStreamReq(JSON.stringify({ repoUrl: 'https://github.com/octocat/hello-world' }))));
    assert.equal(ok.status, 200);
    assert.equal(ok.body.ok, true);
  });

  it('7 & 8. POST /api/web/scan/stream and /api/wp/scan/stream (128 KiB cap, accepts >64 KiB escaped auth)', async () => {
    const quotedVal = 'a"'.repeat(2048); // 4096 chars; JSON-escapes to 6144 bytes each
    const maxAuth = {
      headers: Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`X-Auth-${i}`, quotedVal])),
      cookie: `s=${'c"'.repeat(2047)}`,
    };
    const validBody = JSON.stringify({ url: 'https://target.example', auth: maxAuth });
    assert.ok(Buffer.byteLength(validBody) > 64 * 1024 && Buffer.byteLength(validBody) < 128 * 1024);

    class FakeGateTest {
      constructor() { this.config = { set() {}, data: {} }; }
      init() { return this; }
      async runSuite() { return { results: [], gateStatus: 'passed', totalErrors: 0, totalWarnings: 0 }; }
    }

    for (const rel of ['app/api/web/scan/stream/route.ts', 'app/api/wp/scan/stream/route.ts']) {
      const mod = loadTsRoute(rel, {
        'next/server': nextServer,
        '@/app/lib/full-report-auth': { checkFullReportAccessState: async () => ({ access: 'denied', reason: 'no_session' }) },
        '@/app/lib/web-runtime-gate': { gateRuntimeScan: async () => ({ status: 'unavailable', reason: 'test', checked: false, jobId: null, pollUrl: null }) },
        '@/app/lib/ssrf-guard': { resolveAndValidateUrl: async (u) => ({ ok: true, url: new URL(u) }) },
        '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
        '@/app/lib/engine-entry-resolver.js': { resolveEngineEntry: () => 'fake-engine' },
        'fake-engine': { GateTest: FakeGateTest },
        '@/app/lib/live-scan-deadline': { fetchLivePageUnderDeadline: async () => null },
        '@/app/lib/live-scan-config': { applyLiveScanConfig() {}, resolvePageContent: async (p) => ({ livePage: p, coverage: { inspected: false, reason: 'test' } }) },
        '@/app/lib/site-grade-probe': { probeTls: async () => ({ status: 'not-checked', reason: 'test' }) },
      });
      await assertBounded413(rel, 128 * 1024, (r) => mod.POST(r));
      const bad = await readRes(await mod.POST(makeTextStreamReq('{bad')));
      assert.deepEqual([bad.status, bad.body], [400, { error: 'Invalid JSON body' }], rel);
      const ok = await mod.POST(makeTextStreamReq(validBody));
      assert.equal(ok.status, 200, `${rel}: valid >64 KiB escaped web-scan-auth payload must not 413`);
      assert.match(ok.headers.get('content-type') || '', /text\/event-stream/);
      const sse = await ok.text();
      assert.match(sse, /event: complete/, `${rel}: stream must complete cleanly`);
    }
  });

  it('9. POST /api/control/actions/[name] (64 KiB cap; preserves auth->rate->lookup order & undefined->validate)', async () => {
    const sessions = loadControl('app/lib/control/session.ts');
    const realAuthz = loadControl('app/lib/control/authz.ts');
    const w = makeFakeSql();
    const T0 = new Date('2026-10-31T10:00:00Z');
    const s = await sessions.createSession(w.sql, { login: 'craig', role: 'operator' }, { ua: 'UA-1', ip: '203.0.113.7', now: T0 });
    const wrappedAuthz = { ...realAuthz, requireActor: (req, o) => realAuthz.requireActor(req, o, { sql: w.sql, now: T0 }) };
    const mod = loadControl('app/api/control/actions/[name]/route.ts', {
      'app/lib/control/authz.ts': wrappedAuthz,
      'app/lib/control/rate.ts': { limitSession: async () => null },
    });
    const ctx = { params: Promise.resolve({ name: 'queue.pause' }) };
    const baseHeaders = { ...SAME, 'user-agent': 'UA-1', 'x-forwarded-for': '203.0.113.7' };
    const authedHeaders = { ...baseHeaders, cookie: `gt_console=${s.data.token}` };

    // Order check: unauthenticated oversized body gets 401 (never 413 before requireActor)
    const anonOver = await readRes(await mod.POST(makeDeclaredOversizeReq(64 * 1024, baseHeaders).req, ctx));
    assert.equal(anonOver.status, 401);

    // Authenticated oversized bodies -> 413 with cache-control: no-store
    await assertBounded413('control/actions', 64 * 1024, (r) => mod.POST(r, ctx), authedHeaders);
    const overRes = await readRes(await mod.POST(makeDeclaredOversizeReq(64 * 1024, authedHeaders).req, ctx));
    assert.equal(overRes.body.error, 'payload_too_large');
    assert.equal(overRes.headers['cache-control'], 'no-store');

    // Malformed JSON -> preserves undefined -> validate() 400 invalid_input (never 413)
    const bad = await readRes(await mod.POST(makeTextStreamReq('{bad', authedHeaders), ctx));
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, 'invalid_input');

    // Valid control payload -> 200 ok
    const ok = await readRes(await mod.POST(makeTextStreamReq(JSON.stringify({ input: { paused: true, reason: 'drill' } }), authedHeaders), ctx));
    assert.equal(ok.status, 200);
    assert.equal(ok.body.ok, true);
    assert.equal(ok.body.action, 'queue.pause');
  });
});
