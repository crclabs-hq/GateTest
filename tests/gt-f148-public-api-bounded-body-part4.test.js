'use strict';
// Control-pair tests for [GT-F.148] Part 4: bounded request bodies (HTTP 413) across the final 4 legacy >500L public scan routes.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { analyzeUnboundedRequestBody } = require('../src/core/unbounded-request-body');
const { loadTsRoute, ROOT } = require('./helpers/load-ts-route');
const { loadRoute } = require('./helpers/route-harness');

const TARGET_ROUTES = [
  'website/app/api/playground/scan/stream/route.ts',
  'website/app/api/scan/run/route.ts',
  'website/app/api/scan/server-fix/route.ts',
  'website/app/api/web/scan/route.ts',
];

function makePullStream(chunkCount, chunkSize = 1024) {
  let pulled = 0;
  let cancelled = false;
  const payload = new Uint8Array(chunkSize).fill(0x61); // 'a'
  const stream = new ReadableStream({
    pull(controller) {
      if (pulled >= chunkCount) { controller.close(); return; }
      pulled += 1;
      controller.enqueue(payload);
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  return { stream, getPulled: () => pulled, isCancelled: () => cancelled };
}

function makeBytesStream(bytes) {
  return new ReadableStream({
    start(controller) { controller.enqueue(bytes); controller.close(); },
  });
}

function makeReq({ contentType = 'application/json', contentLength, bodyStream, url = 'https://gatetest.test/api' }) {
  const headers = new Headers();
  if (contentType) headers.set('content-type', contentType);
  if (contentLength !== undefined) headers.set('content-length', String(contentLength));
  return { headers, body: bodyStream, url, cookies: { get: () => undefined } };
}

async function readRes(res) {
  const status = res.status;
  const body = typeof res.json === 'function' ? await res.json() : res.body;
  return { status, body };
}

const fakeNextServer = {
  NextResponse: { json: (body, init) => ({ status: (init && init.status) || 200, headers: (init && init.headers) || {}, body }) },
};

async function assertTriple413(POST, { capBytes, contentType = 'application/json', expectedCode }) {
  const chunkSize = capBytes >= 256 * 1024 ? 16 * 1024 : 1024;
  const chunks = Math.ceil(capBytes / chunkSize) + 16;
  const maxAllowedPulls = Math.ceil(capBytes / chunkSize) + 2;

  // 1. Oversized declared Content-Length -> immediate 413 without reading stream
  const s1 = makePullStream(4, chunkSize);
  const r1 = await readRes(await POST(makeReq({ contentType, contentLength: capBytes + 1, bodyStream: s1.stream })));
  assert.equal(r1.status, 413);
  assert.equal(r1.body.error, 'Request body too large');
  if (expectedCode) assert.equal(r1.body.code, expectedCode);
  assert.equal(s1.getPulled(), 0, 'oversized Content-Length must reject before reading stream');
  assert.equal(s1.stream.locked, false, 'oversized Content-Length must not lock stream');

  // 2. Absent Content-Length (chunked stream) -> early cancellation + 413
  const s2 = makePullStream(chunks, chunkSize);
  const r2 = await readRes(await POST(makeReq({ contentType, bodyStream: s2.stream })));
  assert.equal(r2.status, 413);
  assert.equal(r2.body.error, 'Request body too large');
  assert.equal(s2.isCancelled(), true, 'chunked oversized stream must cancel early');
  assert.ok(s2.getPulled() <= maxAllowedPulls, `pulled ${s2.getPulled()} chunks (> ${maxAllowedPulls})`);

  // 3. Lying small Content-Length: 5 with oversized stream -> early cancellation + 413
  const s3 = makePullStream(chunks, chunkSize);
  const r3 = await readRes(await POST(makeReq({ contentType, contentLength: 5, bodyStream: s3.stream })));
  assert.equal(r3.status, 413);
  assert.equal(r3.body.error, 'Request body too large');
  assert.equal(s3.isCancelled(), true, 'lying small Content-Length stream must cancel early');
  assert.ok(s3.getPulled() <= maxAllowedPulls, `pulled ${s3.getPulled()} chunks (> ${maxAllowedPulls})`);
}

describe('[GT-F.148 Part 4] Static AST verification', () => {
  it('all 4 target routes + bounded-form-body.js parse cleanly with 0 security:unbounded-request-body findings', () => {
    for (const rel of [...TARGET_ROUTES, 'website/app/lib/bounded-form-body.js']) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      const res = analyzeUnboundedRequestBody(src, { filePath: rel });
      assert.deepEqual([res.checked, res.unparsed, res.status, res.findings.length], [true, false, 'clean', 0], rel);
    }
  });

  it('NEGATIVE CONTROL: uncapped req.json() and req.formData() each fire 1 finding', () => {
    const j = analyzeUnboundedRequestBody('export async function POST(req) { const b = await req.json(); return Response.json(b); }');
    assert.deepEqual([j.status, j.findings.length, j.findings[0].call], ['found', 1, 'req.json()']);
    const f = analyzeUnboundedRequestBody('export async function POST(req) { const fd = await req.formData(); return Response.json({ u: fd.get("url") }); }');
    assert.deepEqual([f.status, f.findings.length, f.findings[0].call], ['found', 1, 'req.formData()']);
  });
});

describe('[GT-F.148 Part 4] Runtime 413 & valid-payload controls on all 4 routes', () => {
  it('POST /api/playground/scan/stream: 16 KiB cap (413 triple + 400 invalid JSON + valid control)', async () => {
    const { POST } = loadRoute('website/app/api/playground/scan/stream/route.ts', {
      '@/app/lib/free-suite-limit': { createFreeSuiteGuard: () => async () => ({ allowed: true }) },
      '@/app/lib/password-auth-http': { csrfOk: () => true },
      '@/app/lib/scan-engine-dispatch': { runEngineForTier: async () => ({}), hostedModulesForTier: () => [] },
      '@/app/lib/gluecron-client': { loadRepoFiles: async () => ({}), resolveBaseBranchSha: async () => ({}), withoutServerCredential: (_h, _t, fn) => fn(), gatePublicMerjaxRepo: async () => ({ state: 'private' }) }, // retired-ok: literal compatibility module specifier
    });
    await assertTriple413(POST, { capBytes: 16 * 1024 });

    const bad = await readRes(await POST(makeReq({ bodyStream: makeBytesStream(new TextEncoder().encode('[1,2,3]')) })));
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, 'Invalid JSON body');

    const ok = await readRes(await POST(makeReq({ bodyStream: makeBytesStream(new TextEncoder().encode(JSON.stringify({ repo_url: 'https://example.com/a/b' }))) })));
    assert.equal(ok.status, 400);
    assert.match(ok.body.error, /github\.com/);
  });

  it('POST /api/scan/run: 32 KiB cap (413 triple + 400 invalid JSON + valid control)', async () => {
    const { POST } = loadTsRoute('app/api/scan/run/route.ts', {
      'next/server': fakeNextServer,
      '@/app/lib/admin-auth-origin': { isAdminRequestSameOriginAsync: async () => false },
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      '@/app/lib/paid-run-http': { bindPaidSession: () => ({ ok: false }), claimPaidRun: async () => ({ ok: false }), settlePaidRun: async () => {} },
      '@/app/lib/customer-repo-credential': { readCredentialOrAnonymous: async () => ({ token: '', source: 'anonymous' }) },
      '@/app/lib/gluecron-client': { loadRepoFiles: async () => ({}), resolveRepoAuth: async () => ({ token: '', source: 'none' }), isRepoNotFound: () => false, withoutServerCredential: (_h, _t, fn) => fn() }, // retired-ok: literal compatibility module specifier
      '@/app/lib/scan-engine-dispatch': { runEngineForTier: async () => ({}), CLI_ENGINE_TIERS: new Set() },
      '@/app/lib/scan-modules': { TIERS: { quick: [] } },
      '@/app/lib/gluecron-callback': { sendGluecronCallback: async () => {}, validEventId: () => null }, // retired-ok: literal compatibility module specifier and export name
      '@/app/lib/issue-extractor': { extractIssuesFromModules: () => ({ fixable: [] }) },
      '@/app/lib/scan-telemetry-store': { recordScanBatch: async () => {} },
    });
    await assertTriple413(POST, { capBytes: 32 * 1024 });

    const bad = await readRes(await POST(makeReq({ bodyStream: makeBytesStream(new TextEncoder().encode('null')) })));
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, 'Invalid request');

    const ok = await readRes(await POST(makeReq({
      bodyStream: makeBytesStream(new TextEncoder().encode(JSON.stringify({ repoUrl: 'https://github.com/acme/widgets', tier: 'quick' }))),
    })));
    assert.equal(ok.status, 402);
    assert.match(ok.body.error, /sessionId/);
  });

  it('POST /api/scan/server-fix: 1 MiB cap (413 triple + 400 invalid JSON + ~300 KiB valid multi-module control)', async () => {
    const { POST } = loadTsRoute('app/api/scan/server-fix/route.ts', {
      'next/server': fakeNextServer,
      '@/app/lib/admin-auth-origin': { isAdminRequestSameOriginAsync: async () => false },
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
    });
    await assertTriple413(POST, { capBytes: 1024 * 1024 });

    const bad = await readRes(await POST(makeReq({ bodyStream: makeBytesStream(new TextEncoder().encode('{not-json')) })));
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error, 'Invalid request');

    // Realistic ~300 KiB multi-module forensic findings payload (exceeds 256 KiB, inside 1 MiB cap) succeeds with 200
    const largePayload = JSON.stringify({
      hostname: 'example.com',
      modules: [{ name: 'headers', status: 'failed', details: ['Missing HSTS', ...Array.from({ length: 580 }, (_, i) => `finding-${i}: ${'x'.repeat(500)}`)] }],
    });
    assert.ok(Buffer.byteLength(largePayload) > 290 * 1024 && Buffer.byteLength(largePayload) < 1024 * 1024);
    const ok = await readRes(await POST(makeReq({ bodyStream: makeBytesStream(new TextEncoder().encode(largePayload)) })));
    assert.equal(ok.status, 200);
    assert.equal(ok.body.hostname, 'example.com');
    assert.ok(Array.isArray(ok.body.fixes['Security Headers']) && ok.body.fixes['Security Headers'].length > 0);
  });

  it('POST /api/web/scan: 128 KiB JSON cap + 16 KiB FormData cap (escaped-ASCII auth + multipart boundary controls)', async () => {
    const seenUrls = [];
    const { POST } = loadTsRoute('app/api/web/scan/route.ts', {
      'next/server': fakeNextServer,
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      '@/app/lib/full-report-auth': { checkFullReportAccessState: async () => ({ access: 'denied', reason: 'no_session' }) },
      '@/app/lib/ssrf-guard': { resolveAndValidateUrl: async (u) => { seenUrls.push(u); return { ok: false, reason: 'stopped_in_test' }; } },
    });

    // JSON path: 128 KiB triple 413 + invalid JSON 400
    await assertTriple413(POST, { capBytes: 128 * 1024, contentType: 'application/json', expectedCode: 'invalid_request' });
    const badJson = await readRes(await POST(makeReq({ bodyStream: makeBytesStream(new TextEncoder().encode('{bad')) })));
    assert.equal(badJson.status, 400);
    assert.deepEqual(badJson.body, { error: 'Invalid JSON body', code: 'invalid_request' });

    // JSON valid-payload control: RFC-legal escaped-ASCII sanitizeAuth-valid payload
    // (10 headers + 1 cookie x 4,096 chars with quotes `"a"="b";` -> ~68 KiB > 64 KiB, well under 128 KiB cap)
    const quotedVal = '"a"="b";'.repeat(512); // exact 4,096 chars
    assert.equal(quotedVal.length, 4096);
    const maxAuthHeaders = {};
    for (let i = 0; i < 10; i++) maxAuthHeaders[`X-Auth-${i}`] = quotedVal;
    const maxAuthPayload = JSON.stringify({
      url: 'https://target.example/authed',
      auth: { headers: maxAuthHeaders, cookie: quotedVal },
    });
    assert.ok(Buffer.byteLength(maxAuthPayload) > 64 * 1024 && Buffer.byteLength(maxAuthPayload) < 128 * 1024);
    const okJson = await readRes(await POST(makeReq({ bodyStream: makeBytesStream(new TextEncoder().encode(maxAuthPayload)) })));
    assert.equal(okJson.status, 400);
    assert.equal(okJson.body.code, 'url_not_public', 'escaped-ASCII >64 KiB auth payload must pass 128 KiB body cap and sanitizeAuth');
    assert.equal(seenUrls.at(-1), 'https://target.example/authed');

    // FormData path: 16 KiB triple 413 (multipart + urlencoded) + malformed 400
    await assertTriple413(POST, { capBytes: 16 * 1024, contentType: 'multipart/form-data; boundary=----gtbound', expectedCode: 'invalid_request' });
    await assertTriple413(POST, { capBytes: 16 * 1024, contentType: 'application/x-www-form-urlencoded', expectedCode: 'invalid_request' });
    const badForm = await readRes(await POST(makeReq({ contentType: 'text/plain', bodyStream: makeBytesStream(new TextEncoder().encode('hello')) })));
    assert.equal(badForm.status, 400);
    assert.deepEqual(badForm.body, { error: 'Invalid form body', code: 'invalid_request' });

    // FormData valid-payload control 1: real multipart/form-data boundary extraction
    const fd = new FormData();
    fd.set('url', 'https://target.example/from-multipart');
    const mpReq = new Request('https://gatetest.test/api/web/scan', { method: 'POST', body: fd });
    const okMp = await readRes(await POST(mpReq));
    assert.equal(okMp.status, 400);
    assert.equal(okMp.body.code, 'url_not_public');
    assert.equal(seenUrls.at(-1), 'https://target.example/from-multipart');

    // FormData valid-payload control 2: application/x-www-form-urlencoded
    const okUrlEnc = await readRes(await POST(makeReq({
      contentType: 'application/x-www-form-urlencoded',
      bodyStream: makeBytesStream(new TextEncoder().encode('url=https%3A%2F%2Ftarget.example%2Ffrom-urlencoded')),
    })));
    assert.equal(okUrlEnc.status, 400);
    assert.equal(okUrlEnc.body.code, 'url_not_public');
    assert.equal(seenUrls.at(-1), 'https://target.example/from-urlencoded');
  });
});
