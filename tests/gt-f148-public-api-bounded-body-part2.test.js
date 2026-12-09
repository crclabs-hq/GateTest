'use strict';

// [GT-F.148] Part 2 control-pair proof for 10 public & v1 Next.js API routes:
// 1) Static AST proof via src/core/unbounded-request-body.js (0 findings on all 10 routes; negative control fires).
// 2) Runtime HTTP 413 proof (oversized Content-Length, absent Content-Length chunked stream,
//    lying Content-Length: 5 stream with early reader.cancel()) + valid-payload controls on every route.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { RULE_ID, analyzeUnboundedRequestBody } = require('../src/core/unbounded-request-body');
const { loadTsRoute, ROOT } = require('./helpers/load-ts-route');
const { loadRoute } = require('./helpers/route-harness');

const ROUTES = [
  'website/app/api/account/notifications/route.ts',
  'website/app/api/digest/route.ts',
  'website/app/api/fixes/route.ts',
  'website/app/api/mcp/route.ts',
  'website/app/api/playground/scan/route.ts',
  'website/app/api/watches/route.ts',
  'website/app/api/v1/gates/forensic-scan/route.ts',
  'website/app/api/v1/scan/route.ts',
  'website/app/api/v1/scans/route.ts',
  'website/app/api/wp/scan/route.ts',
];

const NEXT_STUB = {
  NextResponse: class NextResponse {
    constructor(body, init = {}) {
      this.body = body;
      this.status = init.status ?? 200;
      this.headers = new Headers(init.headers || {});
    }
    static json(body, init = {}) {
      const h = new Headers(init.headers || {});
      return { body, status: init.status ?? 200, headers: h, json: async () => body };
    }
  },
};

function makeStreamReq(chunks, headersInit = {}, extra = {}) {
  let pulled = 0;
  let cancelled = false;
  let readerAcquired = false;
  const rawBody = new ReadableStream(
    {
      pull(ctrl) {
        if (pulled < chunks.length) {
          ctrl.enqueue(chunks[pulled++]);
        } else {
          ctrl.close();
        }
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  const body = {
    getReader() {
      readerAcquired = true;
      return rawBody.getReader();
    },
  };
  const headers = new Headers(headersInit);
  const req = {
    headers,
    body,
    nextUrl: new URL(extra.url || 'http://localhost/api/test'),
    url: extra.url || 'http://localhost/api/test',
    ...extra,
  };
  return { req, stats: () => ({ pulled, cancelled, readerAcquired }) };
}

function textChunks(str, chunkSize = 8192) {
  const bytes = new TextEncoder().encode(str);
  const out = [];
  for (let i = 0; i < bytes.length; i += chunkSize) out.push(bytes.subarray(i, i + chunkSize));
  return out.length ? out : [new Uint8Array(0)];
}

function oversizeChunks(capBytes, chunkSize = 8192) {
  const count = Math.ceil((capBytes + chunkSize * 4) / chunkSize);
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const buf = new Uint8Array(chunkSize);
    buf.fill(i === 0 ? 123 : 97); // '{' then 'a'
    out.push(buf);
  }
  return out;
}

async function assertTriple413(invoke, capBytes, headersInit = {}, extra = {}, chunkSize = 8192) {
  // 1. Oversized Content-Length header — refused before reading stream
  const cl = makeStreamReq(textChunks('{"ok":true}'), { ...headersInit, 'content-length': String(capBytes + 1) }, extra);
  const rCl = await invoke(cl.req);
  assert.equal(rCl.status, 413, 'oversized Content-Length must return 413');
  assert.equal(cl.stats().readerAcquired, false, 'oversized Content-Length must not acquire stream reader');
  assert.equal(cl.stats().pulled, 0, 'oversized Content-Length must not pull stream chunks');

  // 2. Absent Content-Length + chunked stream > capBytes — cancelled early
  const chunks = oversizeChunks(capBytes, chunkSize);
  const chunked = makeStreamReq(chunks, headersInit, extra);
  const rChunked = await invoke(chunked.req);
  assert.equal(rChunked.status, 413, 'oversized chunked stream must return 413');
  assert.equal(chunked.stats().cancelled, true, 'oversized chunked stream must cancel reader early');
  assert.ok(chunked.stats().pulled < chunks.length, 'oversized chunked stream must stop before exhausting chunks');

  // 3. Lying small Content-Length: 5 + oversized stream — still cancelled early with 413
  const lying = makeStreamReq(chunks, { ...headersInit, 'content-length': '5' }, extra);
  const rLying = await invoke(lying.req);
  assert.equal(rLying.status, 413, 'lying small Content-Length with oversized stream must return 413');
  assert.equal(lying.stats().cancelled, true, 'lying Content-Length stream must cancel reader early');
  assert.ok(lying.stats().pulled < chunks.length, 'lying Content-Length stream must stop early');
  return rCl;
}

describe('[GT-F.148 Part 2] static AST verification across all 10 routes + negative controls', () => {
  for (const rel of ROUTES) {
    it(`${rel} parses cleanly with 0 ${RULE_ID} findings`, () => {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      const res = analyzeUnboundedRequestBody(src, { filePath: rel });
      assert.deepEqual([res.checked, res.unparsed, res.status, res.findings.length], [true, false, 'clean', 0]);
    });
  }

  it('negative control: uncapped req.json() and req.formData() still fire', () => {
    const badJson = analyzeUnboundedRequestBody('export async function POST(req) { return Response.json(await req.json()); }');
    const badForm = analyzeUnboundedRequestBody('export async function POST(req) { const f = await req.formData(); return Response.json({ u: f.get("url") }); }');
    assert.deepEqual([badJson.status, badJson.findings.length, badJson.findings[0].ruleId], ['found', 1, RULE_ID]);
    assert.deepEqual([badForm.status, badForm.findings.length, badForm.findings[0].ruleId], ['found', 1, RULE_ID]);
  });
});

describe('[GT-F.148 Part 2] runtime HTTP 413 + valid-payload controls on all 10 routes', () => {
  it('1. POST /api/account/notifications enforces 16 KiB cap and accepts valid { optIn }', async () => {
    const sql = async () => [];
    const route = loadTsRoute('app/api/account/notifications/route.ts', {
      'next/server': NEXT_STUB,
      '@/app/lib/password-auth-http': { csrfOk: () => true },
      '@/app/lib/db': { getDb: () => sql },
      '@/app/lib/verified-account': { sessionAccount: async () => ({ state: 'verified', email: 'a@example.com' }), emailNotVerified: () => NEXT_STUB.NextResponse.json({}, { status: 403 }) },
      '@/app/lib/release-notifier': { ensureSchema: async () => {}, verifyUnsubscribeToken: () => null },
    });
    const r413 = await assertTriple413((r) => route.POST(r), 16 * 1024);
    assert.equal(r413.body.error, 'Request body too large');
    const ok = await route.POST(makeStreamReq(textChunks(JSON.stringify({ optIn: true }))).req);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.releaseEmailsOptIn, true);
  });

  it('2. POST /api/digest enforces 16 KiB cap while preserving optional empty body', async () => {
    process.env.GATETEST_ADMIN_PASSWORD = 'test-digest-secret';
    const route = loadTsRoute('app/api/digest/route.ts', {
      'next/server': NEXT_STUB,
      '../../lib/db': { getDb: () => ({}) },
      '@/app/lib/scan-worker': { isAuthorisedTick: () => true },
      '@/app/lib/weekly-digest': {
        runWeeklyDigests: async () => ({ sent: 1, failed: 0, skipped: 0, results: [] }),
        sendRepoDigest: async () => ({ email: { ok: true }, slack: { ok: false } }),
      },
    });
    const authHdr = { authorization: 'Bearer cron-ok' };
    await assertTriple413((r) => route.POST(r), 16 * 1024, authHdr);
    const emptyOk = await route.POST(makeStreamReq([new Uint8Array(0)], authHdr).req);
    assert.equal(emptyOk.status, 200);
    const repoOk = await route.POST(makeStreamReq(textChunks(JSON.stringify({ repo_url: 'https://github.com/acme/app' })), authHdr).req);
    assert.equal(repoOk.status, 200);
  });

  it('3. POST /api/fixes enforces 64 KiB cap with { ok: false, error } envelope and accepts valid fix', async () => {
    process.env.GATETEST_INTERNAL_TOKEN = 'test-fix-token';
    const route = loadTsRoute('app/api/fixes/route.ts', {
      'next/server': NEXT_STUB,
      '@/app/lib/db': { getDb: () => ({}) },
      '@/app/lib/fixes-store': { recordFix: async () => ({ id: 42 }), listFixes: async () => ({ fixes: [] }), getFixStats: async () => ({}) },
    });
    const authHdr = { authorization: 'Bearer test-fix-token' };
    const r413 = await assertTriple413((r) => route.POST(r), 64 * 1024, authHdr);
    assert.equal(r413.body.ok, false);
    const ok = await route.POST(makeStreamReq(textChunks(JSON.stringify({ repoName: 'acme/app', prUrl: 'https://github.com/acme/app/pull/1', modulesFired: ['secrets'] })), authHdr).req);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.id, 42);
  });

  it('4. POST /api/mcp enforces 512 KiB cap with JSON-RPC + CORS envelope and preserves batch arrays', async () => {
    const route = loadTsRoute('app/api/mcp/route.ts', {
      'next/server': NEXT_STUB,
      '@/app/lib/site-url': { SITE_URL: 'https://gatetest.io' },
    });
    const r413 = await assertTriple413((r) => route.POST(r), 512 * 1024, { 'content-type': 'application/json' }, {}, 32 * 1024);
    assert.equal(r413.body.jsonrpc, '2.0');
    assert.equal(r413.body.error.code, -32600);
    assert.equal(r413.headers.get('access-control-allow-origin'), '*');

    const single = await route.POST(makeStreamReq(textChunks(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }))).req);
    assert.equal(single.status, 200);
    assert.equal(single.body.id, 1);

    const batch = await route.POST(makeStreamReq(textChunks(JSON.stringify([
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      { jsonrpc: '2.0', id: 2, method: 'ping' },
    ]))).req);
    assert.equal(batch.status, 200);
    assert.equal(Array.isArray(batch.body), true);
    assert.equal(batch.body.length, 2);
  });

  it('5. POST /api/playground/scan enforces 16 KiB cap and accepts valid repo_url', async () => {
    const route = loadRoute('website/app/api/playground/scan/route.ts', {
      '@/app/lib/free-suite-limit': { createFreeSuiteGuard: () => async () => ({ allowed: true, headers: {} }) },
      '@/app/lib/adoption-track': { trackFunnel: async () => {} },
      '@/app/lib/scan-executor': {
        runScan: async () => ({ status: 'complete', engine: 'cli', modules: [], findings: [], totalModules: 0, totalIssues: 0, duration: 5 }),
      },
      '@/app/lib/gluecron-client': { // retired-ok: compatibility module path imported by route.ts
        resolveBaseBranchSha: async () => ({ sha: 'abc123', defaultBranch: 'main', source: 'api', reason: null }),
        withoutServerCredential: async (_h, _t, fn) => fn(),
        gatePublicMerjaxRepo: async () => ({ state: 'public', ref: 'main' }),
      },
      '@/app/components/howitworks/modules-data': { MODULE_CATEGORIES: [], totalModuleCount: () => 100 },
    });
    const r413 = await assertTriple413((r) => route.POST(r), 16 * 1024);
    assert.equal((await r413.json()).code, 'payload_too_large');
    const ok = await route.POST(makeStreamReq(textChunks(JSON.stringify({ repo_url: 'https://github.com/acme/app' }))).req);
    assert.equal(ok.status, 200);
  });

  it('6. POST and PATCH /api/watches both enforce 16 KiB cap and accept valid payloads', async () => {
    const route = loadTsRoute('app/api/watches/route.ts', {
      'next/server': NEXT_STUB,
      '@/app/lib/admin-guard': { requireAdminRouteAsync: async () => null, adminLoginOfAsync: async () => 'admin' },
      '../../lib/db': { getDb: () => ({}) },
      '@/app/lib/tenant-rls.js': {
        withTenantQuery: async (_sql, _owner, fn) => fn(() => [{ id: 1, target: 'acme/app' }]),
        withTenantTransaction: async (_sql, _owner, fn) => fn(() => []),
      },
    });
    await assertTriple413((r) => route.POST(r), 16 * 1024);
    await assertTriple413((r) => route.PATCH(r), 16 * 1024, {}, { url: 'http://localhost/api/watches?id=1' });
    const postOk = await route.POST(makeStreamReq(textChunks(JSON.stringify({ target_type: 'repo', target: 'acme/app' }))).req);
    assert.equal(postOk.status, 201);
    const patchOk = await route.PATCH(makeStreamReq(textChunks(JSON.stringify({ enabled: false })), {}, { url: 'http://localhost/api/watches?id=1' }).req);
    assert.equal(patchOk.status, 200);
  });

  it('7. POST /api/v1/gates/forensic-scan enforces 16 KiB cap with audit + NO_STORE and accepts valid payload', async () => {
    const audits = [];
    const route = loadTsRoute('app/api/v1/gates/forensic-scan/route.ts', {
      'next/server': NEXT_STUB,
      '@/app/lib/api-key': {
        authenticateApiKey: async () => ({ ok: true, key: { id: 9, name: 'k', tier_allowed: 'quick' } }),
        checkRateLimit: async () => null,
        recordApiCall: async (c) => { audits.push(c.statusCode); },
      },
      '@/app/lib/db': { getDb: () => ({}) },
      '@/app/lib/scan-queue-store': { ensureScanQueueTable: async () => {}, enqueueScan: async () => ({ duplicate: false, id: 1 }) },
    });
    const r413 = await assertTriple413((r) => route.POST(r), 16 * 1024);
    assert.equal(r413.body.code, 'PAYLOAD_TOO_LARGE');
    assert.equal(r413.headers.get('cache-control'), 'no-store');
    assert.deepEqual(audits.slice(0, 3), [413, 413, 413]);
    const ok = await route.POST(makeStreamReq(textChunks(JSON.stringify({ repo_url: 'https://github.com/acme/app', ref: 'main' }))).req);
    assert.equal(ok.status, 202);
  });

  it('8. POST /api/v1/scan enforces 10 MiB cap and accepts large 800 KiB multi-file Mode B direct upload', async () => {
    const statuses = [];
    const route = loadTsRoute('app/api/v1/scan/route.ts', {
      'next/server': NEXT_STUB,
      '@/app/lib/api-key': {
        authenticateApiKey: async () => ({ ok: true, key: { id: 'k1', name: 'k', key_prefix: 'gt_live', tier_allowed: 'quick', rate_limit_per_hour: 60 } }),
        checkRateLimit: async () => null,
        findIdempotentCall: async () => null,
        recordApiCall: async (c) => { statuses.push(c.statusCode); },
      },
      '@/app/lib/scan-executor': {
        runScan: async () => ({ status: 'complete', modules: [], totalIssues: 0, totalModules: 0, duration: 1 }),
        runScanDirect: async () => ({ status: 'complete', modules: [], totalIssues: 0, totalModules: 0, duration: 1, authSource: 'direct', engine: 'cli' }),
      },
      '@/app/lib/slack-notifier': { notifyScanComplete: async () => {} },
      '@/app/lib/site-url': { siteUrl: () => 'https://gatetest.io' },
    });
    await assertTriple413((r) => route.POST(r), 10 * 1024 * 1024, {}, {}, 1024 * 1024);
    assert.deepEqual(statuses.slice(0, 3), [413, 413, 413]);
    const bigDirect = JSON.stringify({
      tier: 'quick',
      files: [
        { path: 'src/a.js', content: 'x'.repeat(400 * 1024) },
        { path: 'src/b.js', content: 'y'.repeat(400 * 1024) },
      ],
    });
    const ok = await route.POST(makeStreamReq(textChunks(bigDirect, 65536)).req);
    assert.equal(ok.status, 200);
  });

  it('9. POST /api/v1/scans enforces 16 KiB cap and accepts valid URL payload', async () => {
    const route = loadTsRoute('app/api/v1/scans/route.ts', {
      'next/server': NEXT_STUB,
      '@/app/lib/api-key': {
        authenticateApiKey: async () => ({ ok: true, key: { id: 3, name: 'k', tier_allowed: 'quick' } }),
        checkRateLimit: async () => null,
        recordApiCall: async () => {},
      },
      '@/app/lib/db': { getDb: () => ({}) },
      '@/app/lib/ssrf-guard': { resolveAndValidateUrl: async (u) => ({ ok: true, url: new URL(u) }) },
      '@/app/lib/scan-queue-store': { ensureScanQueueTable: async () => {}, enqueueScan: async () => ({ duplicate: false, id: 1 }) },
    });
    const r413 = await assertTriple413((r) => route.POST(r), 16 * 1024);
    assert.equal(r413.body.code, 'PAYLOAD_TOO_LARGE');
    const ok = await route.POST(makeStreamReq(textChunks(JSON.stringify({ url: 'https://example.com', suite: 'web' }))).req);
    assert.equal(ok.status, 201);
  });

  it('10. POST /api/wp/scan enforces 128 KiB cap on BOTH JSON and formData, and accepts max-size auth headers', async () => {
    class FakeGateTest {
      constructor() { this.config = { set: () => {}, data: {} }; this.registry = { list: () => [] }; }
      init() { return this; }
      async runSuite() { return { results: [], gateStatus: 'passed', totalErrors: 0, totalWarnings: 0 }; }
    }
    const route = loadTsRoute('app/api/wp/scan/route.ts', {
      'next/server': NEXT_STUB,
      '@/app/lib/full-report-auth': { checkFullReportAccessState: async () => ({ access: 'denied', reason: 'no_session' }) },
      '@/app/lib/ssrf-guard': { resolveAndValidateUrl: async (u) => ({ ok: true, url: new URL(u) }) },
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      '@/app/lib/engine-entry-resolver.js': { resolveEngineEntry: () => 'fake-engine-wp' },
      'fake-engine-wp': { GateTest: FakeGateTest },
      '@/app/lib/live-scan-config': { applyLiveScanConfig: () => {} },
      '@/app/lib/live-scan-deadline': { fetchLivePageUnderDeadline: async () => null },
    });
    // JSON branch: 413 on oversized + 200 on maximum legitimate web-scan-auth (10 x 4 KiB headers + 4 KiB cookie ~ 46 KiB)
    await assertTriple413((r) => route.POST(r), 128 * 1024, { 'content-type': 'application/json' });
    const maxHeaders = {};
    for (let i = 0; i < 10; i += 1) maxHeaders[`X-Custom-${i}`] = 'a'.repeat(4096);
    const maxAuthPayload = JSON.stringify({ url: 'https://wp.example.com', auth: { headers: maxHeaders, cookie: 'c='.padEnd(4096, 'b') } });
    const okJson = await route.POST(makeStreamReq(textChunks(maxAuthPayload), { 'content-type': 'application/json' }).req);
    assert.equal(okJson.status, 200);

    // FormData branch: 413 on oversized + 200 on valid form submission
    await assertTriple413((r) => route.POST(r), 128 * 1024, { 'content-type': 'application/x-www-form-urlencoded' });
    const okForm = await route.POST(makeStreamReq(textChunks('url=https%3A%2F%2Fwp.example.com'), { 'content-type': 'application/x-www-form-urlencoded' }).req);
    assert.equal(okForm.status, 200);
  });
});
