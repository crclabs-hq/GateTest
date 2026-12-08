'use strict';

/**
 * Control-pair verification for [GT-F.148]: bounded JSON request body enforcement
 * (HTTP 413) across the 10 hardened public/customer-facing Next.js API routes.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { RULE_ID, analyzeUnboundedRequestBody } = require('../src/core/unbounded-request-body');
const { loadTsRoute, ROOT } = require('./helpers/load-ts-route');

const TARGET_ROUTES = [
  { rel: 'app/api/chat/route.ts', cap: 64 * 1024, okEnvelope: false },
  { rel: 'app/api/chat/rating/route.ts', cap: 16 * 1024, okEnvelope: false },
  { rel: 'app/api/feedback/route.ts', cap: 64 * 1024, okEnvelope: true },
  { rel: 'app/api/notify/route.ts', cap: 16 * 1024, okEnvelope: true },
  { rel: 'app/api/releases/notify/route.ts', cap: 16 * 1024, okEnvelope: false },
  { rel: 'app/api/dissent/route.ts', cap: 64 * 1024, okEnvelope: true },
  { rel: 'app/api/telemetry/scan/route.ts', cap: 4 * 1024 * 1024, okEnvelope: true },
  { rel: 'app/api/scan/url/route.ts', cap: 16 * 1024, okEnvelope: false },
  { rel: 'app/api/playground/share/route.ts', cap: 16 * 1024, okEnvelope: false },
  { rel: 'app/api/finding/dismiss/route.ts', cap: 32 * 1024, okEnvelope: true },
];

const nextServerMock = {
  NextRequest: class {},
  NextResponse: {
    json: (body, init = {}) => ({
      status: init.status || 200,
      body,
      headers: new Headers(init.headers || {}),
    }),
  },
};

function makeChunkedRequest(chunkBytes, totalChunks, headers = {}) {
  const stats = { chunksPulled: 0, cancelled: false };
  const body = new ReadableStream({
    pull(controller) {
      if (stats.chunksPulled >= totalChunks) {
        controller.close();
        return;
      }
      stats.chunksPulled += 1;
      controller.enqueue(new Uint8Array(chunkBytes).fill(0x61));
    },
    cancel() {
      stats.cancelled = true;
    },
  }, { highWaterMark: 0 });
  const req = new Request('https://example.test/api/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
    duplex: 'half',
  });
  req.cookies = { get: () => undefined };
  return { req, stats };
}

function makeContentLengthRequest(declaredBytes, headers = {}) {
  const stats = { chunksPulled: 0 };
  const body = new ReadableStream({
    pull(controller) {
      stats.chunksPulled += 1;
      controller.enqueue(new TextEncoder().encode('{}'));
      controller.close();
    },
  }, { highWaterMark: 0 });
  const req = {
    method: 'POST',
    headers: new Headers({ 'content-type': 'application/json', 'content-length': String(declaredBytes), ...headers }),
    body,
    cookies: { get: () => undefined },
  };
  return { req, stats };
}

function makeJsonRequest(raw, headers = {}) {
  const req = new Request('https://example.test/api/test', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof raw === 'string' ? raw : JSON.stringify(raw),
  });
  req.cookies = { get: () => undefined };
  return req;
}

function loadRouteHarness(rel, spy) {
  const limiterMock = { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) };
  const common = { 'next/server': nextServerMock };
  switch (rel) {
    case 'app/api/chat/route.ts':
      return loadTsRoute(rel, {
        ...common,
        '@/app/lib/password-auth-http': { csrfOk: () => true },
        '@/app/lib/db': { getDb: () => ({}) },
        '@/app/lib/customer-session': { CUSTOMER_COOKIE_NAME: 'gt_cust' },
        '@/app/lib/verified-account': { accountFromToken: () => ({ state: 'signed_out' }) },
        '@/app/lib/support/chat-handler': {
          supportAgentEnabled: () => false,
          handleChat: async (args) => { spy.called += 1; spy.body = args.body; return { status: 200, body: { text: 'ok' } }; },
        },
        '@/app/lib/mail-transport': { deliver: async () => {} },
      });
    case 'app/api/chat/rating/route.ts':
      return loadTsRoute(rel, {
        ...common,
        '@/app/lib/password-auth-http': { csrfOk: () => true },
        '@/app/lib/db': { getDb: () => ({}) },
        '@/app/lib/customer-session': { CUSTOMER_COOKIE_NAME: 'gt_cust' },
        '@/app/lib/verified-account': { accountFromToken: () => ({ state: 'signed_out' }) },
        '@/app/lib/support/chat-handler': { supportAgentEnabled: () => true },
        '@/app/lib/support/store': {
          RATINGS: ['up', 'down'],
          ensureSupportSchema: async () => {},
          ownerKeyFor: () => null,
          rateConversation: async (_sql, arg) => { spy.called += 1; spy.body = arg; return true; },
        },
      });
    case 'app/api/feedback/route.ts':
      return loadTsRoute(rel, {
        ...common,
        '@/app/lib/db': { getDb: () => ({}) },
        '@/app/lib/api-error': { redactForLog: (s) => s },
        '@lib/rate-limit': { createLimiter: () => ({ guard: async () => ({ allowed: true }) }), PRESETS: { feedback: { windowMs: 60000, maxRequests: 100 } } },
        '@/app/lib/feedback-redact': { validateFeedbackBody: (b) => ({ ok: true, event: { surface: String(b.surface || 'web'), rating: 'up', tier: null, scanId: null, rule: null, page: null, text: null } }) },
        '@/app/lib/feedback-store': {
          ensureFeedbackSchema: async () => {},
          recordFeedback: async (_sql, ev) => { spy.called += 1; spy.body = ev; return 'fb_1'; },
          markEscalated: async () => true,
          countRecentByIp: async () => ({ count: 0, ttl: 0 }),
          findRecentEscalation: async () => null,
        },
        '@/app/lib/feedback-escalation': {
          escalationDecision: () => ({ kind: 'none', reason: 'positive' }),
          escalate: async () => ({ status: 'skipped', checked: true, escalated: false }),
          isIssueOpen: async () => false,
          resolveFeedbackToken: () => ({ token: null, source: null }),
          createFeedbackBridge: () => null,
          DEDUPE_DAYS: 7,
        },
      });
    case 'app/api/notify/route.ts':
      return loadTsRoute(rel, {
        ...common,
        ...limiterMock,
        '@/app/lib/password-auth-http': { csrfOk: () => true },
        '@/app/lib/db': { getDb: () => ({}) },
        '@/app/lib/notify-store': {
          addSignup: async (_sql, arg) => { spy.called += 1; spy.body = arg; return { ok: true, alreadySignedUp: false }; },
          isValidEmail: (e) => typeof e === 'string' && e.includes('@'),
          VALID_TOPICS: new Set(['gluecron']),
        },
      });
    case 'app/api/releases/notify/route.ts':
      return loadTsRoute(rel, {
        ...common,
        '@/app/lib/db': { getDb: () => ({}) },
        '@/app/lib/github-signature': { safeEqual: (a, b) => a === b },
        '@/app/lib/release-notifier': {
          releaseNotifyEnabled: () => true,
          notifyRelease: async (arg) => { spy.called += 1; spy.body = arg; return { status: 'sent', sent: 1, skipped: 0 }; },
        },
      });
    case 'app/api/dissent/route.ts':
      return loadTsRoute(rel, {
        ...common,
        '@/app/lib/admin-guard': { requireAdminRouteAsync: async () => null },
        '@/app/lib/db': { getDb: () => ({}) },
        '@/app/lib/api-error': { publicError: () => ({ error: 'err' }) },
        '@/app/lib/dissent-store.js': {
          DISSENT_KINDS: { FALSE_POSITIVE: 'false_positive' },
          ensureDissentTable: async () => {},
          recordDissent: async (arg) => { spy.called += 1; spy.body = arg; return { id: 9 }; },
        },
      });
    case 'app/api/telemetry/scan/route.ts':
      return loadTsRoute(rel, {
        ...common,
        ...limiterMock,
        '@/app/lib/scan-telemetry-store': {
          recordScanBatch: async (records) => { spy.called += 1; spy.body = records; return { ok: true, accepted: records.length, rejected: 0, rulesRefused: 0 }; },
        },
        '@/app/lib/api-key': { authenticateTelemetryKey: async () => ({ ok: false }) },
        '@/app/lib/usage-ledger': { recordLocalSurfaceUsage: async () => ({ state: 'ok', written: 0 }) },
        '@/app/lib/adoption-events': { recordLocalInstall: async () => ({ state: 'ok' }) },
      });
    case 'app/api/scan/url/route.ts':
      return loadTsRoute(rel, {
        ...common,
        ...limiterMock,
        '@/app/lib/website-scanner': { scanWebsite: async (u) => { spy.called += 1; spy.body = u; return { score: 95, findings: [] }; } },
        '@/app/lib/ssrf-guard': { resolveAndValidateUrl: async (u) => ({ ok: true, url: new URL(u) }) },
      });
    case 'app/api/playground/share/route.ts':
      return loadTsRoute(rel, {
        ...common,
        '@/app/lib/share-token': {
          verifyShare: (t) => { spy.called += 1; spy.body = t; return t === 'valid-tok' ? { result: { grade: 'A' } } : { error: 'invalid' }; },
        },
      });
    case 'app/api/finding/dismiss/route.ts':
      return loadTsRoute(rel, {
        ...common,
        ...limiterMock,
        '@/app/lib/finding-feedback-store': {
          VALID_REASONS: new Set(['false-positive']),
          recordDismissal: async (arg) => { spy.called += 1; spy.body = arg; return { ok: true, id: 12 }; },
        },
        '@/app/lib/api-key': { authenticateTelemetryKey: async () => ({ ok: false }) },
        '@/app/lib/db': { getDb: () => ({}) },
        '@/app/lib/noise-dismissals': { ownerForDismissal: async () => null },
        '@/app/lib/usage-ledger': { ensureSchema: async () => {} },
      });
    default:
      throw new Error(`Unhandled route ${rel}`);
  }
}

const VALID_PAYLOADS = {
  'app/api/chat/route.ts': { message: 'How does GateTest work?' },
  'app/api/chat/rating/route.ts': { conversationId: 'sc_1', rating: 'up' },
  'app/api/feedback/route.ts': { surface: 'web', rating: 'up' },
  'app/api/notify/route.ts': { email: 'dev@example.com', topic: 'gluecron' },
  'app/api/releases/notify/route.ts': { version: '1.2.3' },
  'app/api/dissent/route.ts': { repoUrl: 'https://example.com/org/repo', module: 'security', kind: 'false_positive' },
  'app/api/telemetry/scan/route.ts': { records: [{ source: 'cli', suite: 'quick', gateStatus: 'PASSED' }] },
  'app/api/scan/url/route.ts': { url: 'https://example.com' },
  'app/api/playground/share/route.ts': { t: 'valid-tok' },
  'app/api/finding/dismiss/route.ts': { rule: 'security:eval', reason: 'false-positive' },
};

describe('[GT-F.148] static AST verification across all 10 public API routes', () => {
  it('all 10 hardened routes parse cleanly and produce 0 security:unbounded-request-body findings', () => {
    for (const { rel } of TARGET_ROUTES) {
      const fullPath = path.join(ROOT, 'website', rel);
      const src = fs.readFileSync(fullPath, 'utf8');
      const res = analyzeUnboundedRequestBody(src, { filePath: `website/${rel}` });
      assert.deepEqual(
        [res.checked, res.unparsed, res.status, res.findings.length],
        [true, false, 'clean', 0],
        `expected clean AST analysis for website/${rel}, got ${JSON.stringify(res)}`,
      );
    }
  });

  it('negative control: unhardened POST handler calling await req.json() still fires 1 finding', () => {
    const unhardened = 'export async function POST(req) { const b = await req.json(); return Response.json(b); }';
    const res = analyzeUnboundedRequestBody(unhardened, { filePath: 'website/app/api/unhardened/route.ts' });
    assert.deepEqual([res.checked, res.unparsed, res.status, res.findings.length], [true, false, 'found', 1]);
    assert.equal(res.findings[0].ruleId, RULE_ID);
  });
});

describe('[GT-F.148] runtime HTTP 413 enforcement (Content-Length + chunked streams + valid controls)', () => {
  for (const { rel, cap, okEnvelope } of TARGET_ROUTES) {
    it(`${rel}: enforces ${cap}B cap on Content-Length & chunked stream without buffering full stream, allows valid payload`, async () => {
      const prevEnv = {
        DATABASE_URL: process.env.DATABASE_URL,
        GATETEST_INTERNAL_TOKEN: process.env.GATETEST_INTERNAL_TOKEN,
      };
      process.env.DATABASE_URL = 'postgres://fixture-not-real/db'; // gluecron:allow-secret
      process.env.GATETEST_INTERNAL_TOKEN = 'test-internal-token-fixture'; // gluecron:allow-secret
      const authHeaders = rel === 'app/api/releases/notify/route.ts'
        ? { authorization: 'Bearer test-internal-token-fixture' }
        : {};
      try {
        const spy = { called: 0, body: null };
        const route = loadRouteHarness(rel, spy);

        // 1. Oversized Content-Length -> HTTP 413 without touching body stream or downstream handler.
        const cl = makeContentLengthRequest(cap + 1, authHeaders);
        const clRes = await route.POST(cl.req);
        assert.equal(clRes.status, 413, `${rel} Content-Length over cap must return 413`);
        assert.equal(cl.stats.chunksPulled, 0, `${rel} must not read stream when Content-Length exceeds cap`);
        assert.equal(spy.called, 0, `${rel} must not reach downstream handler on 413`);
        if (okEnvelope) assert.equal(clRes.body.ok, false);

        // 2. Oversized chunked stream with NO Content-Length -> HTTP 413 before buffering all chunks.
        const chunkSize = Math.max(8 * 1024, Math.ceil(cap / 16));
        const totalChunks = Math.ceil(cap / chunkSize) + 20;
        const chunked = makeChunkedRequest(chunkSize, totalChunks, authHeaders);
        assert.equal(chunked.req.headers.get('content-length'), null);
        const chunkRes = await route.POST(chunked.req);
        assert.equal(chunkRes.status, 413, `${rel} chunked stream over cap must return 413`);
        assert.equal(chunked.stats.cancelled, true, `${rel} must cancel oversized chunked stream`);
        assert.ok(
          chunked.stats.chunksPulled < totalChunks,
          `${rel} must abort before buffering full stream (pulled ${chunked.stats.chunksPulled}/${totalChunks})`,
        );
        assert.equal(spy.called, 0, `${rel} must not reach downstream handler on chunked 413`);

        // 3. Valid payload under cap -> reaches handler cleanly (not 413, not 400).
        const okRes = await route.POST(makeJsonRequest(VALID_PAYLOADS[rel], authHeaders));
        assert.ok(okRes.status === 200 || okRes.status === 204, `${rel} valid payload expected 200/204, got ${okRes.status}`);
        assert.equal(spy.called, 1, `${rel} valid payload must reach downstream handler`);
      } finally {
        for (const [k, v] of Object.entries(prevEnv)) {
          if (v === undefined) delete process.env[k];
          else process.env[k] = v;
        }
      }
    });
  }

  it('playground/share preserves 200 invalid verdict on malformed/missing JSON while returning 413 on oversized body', async () => {
    const spy = { called: 0, body: null };
    const route = loadRouteHarness('app/api/playground/share/route.ts', spy);
    const badRes = await route.POST(makeJsonRequest('{broken-json'));
    assert.equal(badRes.status, 200);
    assert.equal(badRes.body.verdict, 'invalid');
    assert.equal(badRes.headers.get('cache-control'), 'no-store');

    const bigRes = await route.POST(makeContentLengthRequest(16 * 1024 + 1).req);
    assert.equal(bigRes.status, 413);
    assert.equal(bigRes.headers.get('cache-control'), 'no-store');
  });

  it('scan/url preserves { error, code } shape on both 400 malformed JSON and 413 oversized payload', async () => {
    const spy = { called: 0, body: null };
    const route = loadRouteHarness('app/api/scan/url/route.ts', spy);
    const badRes = await route.POST(makeJsonRequest('{bad'));
    assert.equal(badRes.status, 400);
    assert.equal(badRes.body.code, 'invalid_request');

    const bigRes = await route.POST(makeContentLengthRequest(16 * 1024 + 1).req);
    assert.equal(bigRes.status, 413);
    assert.equal(bigRes.body.code, 'payload_too_large');
  });

  it('telemetry/scan accepts realistic ~350 KiB multi-record CLI batch and rejects > 4 MiB with 413', async () => {
    const spy = { called: 0, body: null };
    const route = loadRouteHarness('app/api/telemetry/scan/route.ts', spy);
    const modules = Array.from({ length: 20 }, (_, i) => ({ name: `mod_${i}`, errors: i % 3, warnings: 1, soft: 0, status: 'ok' }));
    const rules = Array.from({ length: 20 }, (_, i) => ({ id: `security:rule-${i}`, fired: 1, silenced: 0 }));
    const records = Array.from({ length: 200 }, () => ({ source: 'cli', suite: 'quick', gateStatus: 'PASSED', durationMs: 420, modules, rules }));
    const raw = JSON.stringify({ records });
    assert.ok(Buffer.byteLength(raw, 'utf8') > 300 * 1024, `expected >300 KiB batch, got ${Buffer.byteLength(raw, 'utf8')}`);
    const okRes = await route.POST(makeJsonRequest(raw));
    assert.equal(okRes.status, 200);
    assert.equal(spy.called, 1);
    assert.equal(spy.body.length, 200);

    const overRes = await route.POST(makeContentLengthRequest(4 * 1024 * 1024 + 1).req);
    assert.equal(overRes.status, 413);
    assert.equal(spy.called, 1);
  });

  it('lying small Content-Length (5B) with oversized stream is rejected with 413 and early cancellation', async () => {
    const spy = { called: 0, body: null };
    const route = loadRouteHarness('app/api/scan/url/route.ts', spy);
    const lying = makeChunkedRequest(8 * 1024, 20, { 'content-length': '5' });
    const res = await route.POST(lying.req);
    assert.equal(res.status, 413);
    assert.equal(res.body.code, 'payload_too_large');
    assert.equal(lying.stats.cancelled, true);
    assert.ok(lying.stats.chunksPulled < 20, `expected early abort, pulled ${lying.stats.chunksPulled}/20`);
    assert.equal(spy.called, 0);
  });
});
