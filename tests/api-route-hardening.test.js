'use strict';

/**
 * API-HARDEN: behaviour of the real route handlers at their I/O boundary.
 *
 * Each route is loaded for real (tests/helpers/load-ts-route.js); only the
 * network edge (database, limiter, DNS, sockets) is a double. Every rule has
 * its control: the same call without the fault returns the normal answer, so a
 * handler that always errors (or never does) fails one half.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { makeGuardedLookup } = require('../src/core/ssrf-guard');

const res = (body, init = {}) => ({ status: init.status || 200, body, headers: init.headers || {}, json: async () => body });
const NEXT = { NextResponse: { json: res }, NextRequest: class {} };

/** Capture console.error for the duration of fn; returns the lines. */
async function captureErrors(fn) {
  const lines = [];
  const original = console.error;
  console.error = (...a) => { lines.push(a.map(String).join(' ')); };
  try { await fn(); } finally { console.error = original; }
  return lines;
}

const jsonReq = (body, extra = {}) => ({ json: async () => body, headers: new Headers(), ...extra });

describe('events/push and webhook: a throw at the boundary is a fixed-shape error and a log line', () => {
  const load = (getDb, processPushEvent) => loadTsRoute('app/api/events/push/route.ts', {
    'next/server': NEXT,
    '@/app/lib/db': { getDb },
    '@/app/lib/events-push': { processPushEvent },
    '@/app/lib/scan-queue-store': {},
  });
  const req = () => ({ text: async () => '{}', headers: new Headers() });

  it('processPushEvent throwing is a 500 with a stable code, no internal text, and is logged', async () => {
    const { POST } = load(() => ({}), async () => { throw new Error('connect ECONNREFUSED postgres://user:pw@10.0.0.9/db'); });
    let r;
    const lines = await captureErrors(async () => { r = await POST(req()); });
    assert.strictEqual(r.status, 500);
    assert.deepStrictEqual(r.body, { error: 'processing_failed', code: 'EVENTS_PUSH_PROCESSING_FAILED' });
    assert.ok(lines.some((l) => l.includes('EVENTS_PUSH_PROCESSING_FAILED')), 'the throw is logged');
    assert.ok(!JSON.stringify(r.body).includes('postgres'));
  });
  it('getDb throwing is a 503 with a fixed code, not err.message', async () => {
    const { POST } = load(() => { throw new Error('DATABASE_URL=postgres://secret'); }, async () => ({ status: 202, body: {} }));
    let r;
    await captureErrors(async () => { r = await POST(req()); });
    assert.strictEqual(r.status, 503);
    assert.deepStrictEqual(r.body, { error: 'database_unavailable', code: 'EVENTS_PUSH_DB_UNAVAILABLE' });
  });
  it('control: a normal result passes through untouched', async () => {
    const { POST } = load(() => ({}), async () => ({ status: 202, body: { queued: true, eventId: 'e1' } }));
    const r = await POST(req());
    assert.strictEqual(r.status, 202);
    assert.deepStrictEqual(r.body, { queued: true, eventId: 'e1' });
  });
  it('webhook: getDb throwing is a fixed 503 (no err.message); a normal result still passes', async () => {
    const mk = (getDb) => loadTsRoute('app/api/webhook/route.ts', {
      'next/server': NEXT, '@/app/lib/db': { getDb },
      '@/app/lib/github-events': { processGitHubEvent: async () => ({ status: 200, body: { ok: 1 } }) },
      '@/app/lib/scan-queue-store': {},
      '@/app/lib/github-app': {}, // TS module (GT-C.31 install path); the 503 and pass-through paths never call it
    });
    const rq = () => ({ text: async () => '{}', headers: new Headers() });
    let bad;
    await captureErrors(async () => { bad = await mk(() => { throw new Error('secret dsn'); }).POST(rq()); });
    assert.deepStrictEqual(bad.body, { error: 'database_unavailable', code: 'WEBHOOK_DB_UNAVAILABLE' });
    assert.strictEqual(bad.status, 503);
    const ok = await mk(() => ({})).POST(rq());
    assert.strictEqual(ok.status, 200);
  });
});

describe('memory: the booked status is the real one and store errors are handled', () => {
  function load({ setValue }) {
    const calls = [];
    const route = loadTsRoute('app/api/memory/route.ts', {
      'next/server': NEXT,
      '@/app/lib/api-key': {
        authenticateApiKey: async () => ({ ok: true, key: { id: 'k1', customer_email: 'a@b.c', tier_allowed: 'scan_fix' } }),
        checkRateLimit: async () => null,
        recordApiCall: async (p) => { calls.push(p); },
      },
      '@/app/lib/customer-memory': {
        ensureMemoryTable: async () => {}, tierAllowed: () => true,
        validateScope: (v) => ({ ok: true, value: v }), validateKey: (v) => ({ ok: true, value: v }),
        validateValue: (v) => ({ ok: true, value: v }),
        setValue, getValue: async () => null, listKeys: async () => [], deleteValue: async () => true,
      },
    });
    return { route, calls };
  }
  const post = () => jsonReq({ scope: 's', key: 'k', value: 'v' });

  it('a failing store is a fixed 500, booked as 500 (never 200), and logged', async () => {
    const { route, calls } = load({ setValue: async () => { throw new Error('relation "customer_memory" does not exist'); } });
    let r;
    const lines = await captureErrors(async () => { r = await route.POST(post()); });
    assert.strictEqual(r.status, 500);
    assert.deepStrictEqual(r.body, { error: 'memory_store_failed', code: 'MEMORY_STORE_FAILED' });
    assert.deepStrictEqual(calls.map((c) => c.statusCode), [500]);
    assert.ok(lines.some((l) => l.includes('MEMORY_STORE_FAILED')));
  });
  it('control: a successful write is booked as 200 after the work', async () => {
    const { route, calls } = load({ setValue: async () => {} });
    const r = await route.POST(post());
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(calls.map((c) => c.statusCode), [200]);
  });
  it('a `null` JSON body is a 400, not a TypeError', async () => {
    const { route } = load({ setValue: async () => {} });
    const r = await route.POST(jsonReq(null));
    assert.strictEqual(r.status, 400);
  });
});

describe('noise: days is clamped; dismissals honours its 503 not_checked contract', () => {
  function loadNoise(seen) {
    return loadTsRoute('app/api/noise/route.ts', {
      'next/server': NEXT,
      '@/app/lib/scan-telemetry-store': { readRuleNoiseRows: async (o) => { seen.push(o.days); return { ok: true, rows: [], windowDays: o.days }; } },
      '@/app/lib/rule-noise': { aggregateRuleNoise: () => ({ scans: 0 }), noisePublication: () => [], MIN_FINDINGS_FLOOR: 1, DEFAULT_MIN_SILENCED_RATE: 0.5 },
    });
  }
  const q = (days) => ({ nextUrl: { searchParams: new URLSearchParams(days === undefined ? '' : `days=${days}`) } });

  it('1e308 and negatives are clamped; a sane value and the default pass through', async () => {
    const seen = [];
    const { GET } = loadNoise(seen);
    for (const d of ['1e308', '-5', '0', '30', undefined, 'abc']) await GET(q(d));
    assert.deepStrictEqual(seen, [365, 1, 1, 30, 90, 90]);
  });

  function loadDismissals(ensure) {
    return loadTsRoute('app/api/noise/dismissals/route.ts', {
      'next/server': NEXT,
      '@/app/lib/db': { getDb: () => ({}) },
      '@/app/lib/api-key': { authenticateTelemetryKey: async () => ({ ok: false, status: 401, error: 'no key' }) },
      '@/app/lib/finding-feedback-store': { ensureDismissalsSchema: ensure },
    });
  }
  it('a database outage (throw) is 503 not_checked with fixed text', async () => {
    const { GET } = loadDismissals(async () => { throw new Error('connection terminated: host=10.1.2.3'); });
    let r;
    await captureErrors(async () => { r = await GET({ headers: new Headers() }); });
    assert.strictEqual(r.status, 503);
    assert.deepStrictEqual(r.body, { status: 'not_checked', reason: 'dismissals store not checked' });
  });
  it('a schema that is behind (ok:false) is 503 not_checked', async () => {
    const { GET } = loadDismissals(async () => ({ ok: false, state: 'not_checked', reason: 'behind' }));
    const r = await GET({ headers: new Headers() });
    assert.strictEqual(r.status, 503);
    assert.strictEqual(r.body.status, 'not_checked');
  });
  it('control: a healthy schema reaches the handler (an unauthenticated caller is not a 503)', async () => {
    const { GET } = loadDismissals(async () => ({ ok: true }));
    const r = await GET({ headers: new Headers() });
    assert.notStrictEqual(r.status, 503);
  });
});

describe('scan/recommend: limiter first, typed url, null body, price from its one home', () => {
  function load(limiter) {
    const calls = { resolve: 0, detect: 0 };
    const route = loadTsRoute('app/api/scan/recommend/route.ts', {
      'next/server': NEXT,
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => limiter }) },
      '@/app/lib/ssrf-guard': { resolveAndValidateUrl: async (u) => { calls.resolve++; return { ok: true, url: new URL(u) }; } },
      '@/app/lib/url-stack-detector': { detectStackForUrl: async () => { calls.detect++; return { ok: false, error: 'blocked' }; } },
    });
    return { route, calls };
  }
  const allowed = { allowed: true };

  it('a limiter hit is a 429 before any DNS or network work', async () => {
    const { route, calls } = load({ allowed: false, status: 429, body: { error: 'slow down' }, headers: {} });
    const r = await route.POST(jsonReq({ url: 'https://example.com' }));
    assert.strictEqual(r.status, 429);
    assert.deepStrictEqual(calls, { resolve: 0, detect: 0 });
  });
  it('null, array and non-string url are 400 and never resolved', async () => {
    const { route, calls } = load(allowed);
    for (const body of [null, [], 'x', { url: 5 }, { url: { a: 1 } }, { url: 'https://a.example/' + 'x'.repeat(3000) }]) {
      const r = await route.POST(jsonReq(body));
      assert.strictEqual(r.status, 400, JSON.stringify(body).slice(0, 40));
    }
    assert.strictEqual(calls.resolve, 0);
  });
  it('the limiter is the publicApi preset (30/min), not webScan: UrlScanFlow calls this on a debounce', () => {
    const seen = [];
    loadTsRoute('app/api/scan/recommend/route.ts', {
      'next/server': NEXT,
      '@/app/lib/db-rate-limit': { dbLimiter: (o) => { seen.push(o); return { guard: async () => ({ allowed: true }) }; } },
      '@/app/lib/ssrf-guard': {}, '@/app/lib/url-stack-detector': {},
    });
    assert.deepStrictEqual(seen.map((o) => [o.namespace, o.preset]), [['scan-recommend', 'publicApi']]);
    const { PRESETS } = require('../lib/rate-limit');
    assert.ok(PRESETS.publicApi.maxRequests >= 30 && PRESETS.publicApi.windowMs === 60_000);
    assert.ok(PRESETS.publicApi.maxRequests > PRESETS.webScan.maxRequests, 'control: webScan is the stricter preset');
  });
  it('control: a valid url passes and the fallback price is the recommender table, not a typed number', async () => {
    const { route, calls } = load(allowed);
    const r = await route.POST(jsonReq({ url: 'https://example.com' }));
    const { TIER_DESCRIPTIONS } = require('../website/app/lib/suite-recommender');
    assert.strictEqual(r.status, 200);
    assert.strictEqual(calls.resolve, 1);
    assert.strictEqual(r.body.recommendation.priceUsd, TIER_DESCRIPTIONS.quick.priceUsd);
    assert.strictEqual(r.body.recommendation.tierDescription, TIER_DESCRIPTIONS.quick.description);
  });
});

/** Doubles for the node socket modules; every dial goes through opts.lookup like the real ones. */
function socketDoubles(lookupImpl) {
  const dials = [];
  const sock = () => {
    const s = new EventEmitter();
    Object.assign(s, { setTimeout() {}, end() {}, destroy() {}, getProtocol: () => 'TLSv1.3', getPeerCertificate: () => ({ subject: { CN: 'x' }, issuer: { O: 'CA' }, valid_to: new Date(Date.now() + 90 * 864e5).toISOString() }) });
    return s;
  };
  const request = (url, opts, cb) => {
    const s = sock();
    s.end = () => {
      if (typeof opts.lookup !== 'function') { dials.push({ pinned: false, err: null, address: 'unpinned' }); s.emit('error', new Error('x')); return; }
      opts.lookup('rebind.example.com', {}, (err, address) => {
        dials.push({ pinned: true, err: err ? err.message : null, address });
        setImmediate(() => s.emit('error', err || new Error('stop')));
      });
    };
    return s;
  };
  const tls = { connect(opts, cb) { const s = sock(); if (typeof opts.lookup !== 'function') { dials.push({ pinned: false, err: null, address: 'unpinned' }); } else { opts.lookup(opts.host, {}, (err, address) => { dials.push({ pinned: true, err: err ? err.message : null, address }); setImmediate(() => { if (err) s.emit('error', err); else cb(); }); }); } return s; } };
  const dnsErr = (...a) => a[a.length - 1](new Error('ENOTFOUND'));
  const dns = { resolve4: dnsErr, resolve6: dnsErr, resolveMx: dnsErr, resolveTxt: dnsErr, lookup: dnsErr };
  return { dials, mods: { https: { request }, http: { request }, tls, dns } };
}

describe('scan/server and scan/nuclear: limiter before DNS, typed url, rebinding never dialled', () => {
  const publicLookup = (h, o, cb) => cb(null, '93.184.216.34', 4);
  const rebindLookup = (h, o, cb) => cb(null, '127.0.0.1', 4);
  const okGuard = (order) => ({ resolveAndValidateUrl: async (u) => { order.push('resolve'); return { ok: true, url: new URL(u) }; }, guardedLookup: null, isPrivateOrReservedIp: require('../src/core/ssrf-guard').isPrivateOrReservedIp });

  function loadServer({ lookup, order }) {
    const { dials, mods } = socketDoubles(lookup);
    const guard = okGuard(order);
    guard.guardedLookup = makeGuardedLookup({ lookup });
    const route = loadTsRoute('app/api/scan/server/route.ts', {
      'next/server': NEXT,
      '@/app/lib/ssrf-guard': guard,
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => { order.push('limiter'); return { allowed: true }; } }) },
      https: mods.https, http: mods.http, tls: mods.tls, dns: mods.dns, net: {},
    });
    return { route, dials };
  }

  it('server: the limiter runs before the DNS resolution', async () => {
    const order = [];
    const { route } = loadServer({ lookup: publicLookup, order });
    await route.POST(jsonReq({ url: 'https://example.com' }));
    assert.deepStrictEqual(order.slice(0, 2), ['limiter', 'resolve']);
  });
  it('server: null body and a non-string url are 400 and resolve nothing', async () => {
    const order = [];
    const { route } = loadServer({ lookup: publicLookup, order });
    for (const body of [null, [], { url: 5 }, { url: {} }]) assert.strictEqual((await route.POST(jsonReq(body))).status, 400);
    assert.deepStrictEqual(order, []);
  });
  it('server: a name that rebinds to a private address after validation is never connected to', async () => {
    const { route, dials } = loadServer({ lookup: rebindLookup, order: [] });
    await route.POST(jsonReq({ url: 'https://rebind.example.com' }));
    assert.ok(dials.length >= 3, 'tls, HEAD and GET each tried to dial');
    for (const d of dials) {
      assert.strictEqual(d.pinned, true, 'every socket carries the guarded lookup');
      assert.strictEqual(d.err, 'resolves-to-private-address');
    }
  });
  it('server control: a name that stays public is dialled through the same guarded lookup', async () => {
    const { route, dials } = loadServer({ lookup: publicLookup, order: [] });
    await route.POST(jsonReq({ url: 'https://example.com' }));
    assert.ok(dials.length >= 3);
    for (const d of dials) { assert.strictEqual(d.pinned, true); assert.strictEqual(d.err, null); assert.strictEqual(d.address, '93.184.216.34'); }
  });

  function loadNuclear({ resolveTo, order }) {
    const { dials, mods } = socketDoubles(publicLookup);
    const probes = [];
    class Socket extends EventEmitter {
      setTimeout() {} destroy() {}
      connect(port, host) { probes.push(host); setImmediate(() => this.emit('connect')); }
    }
    const dns = { ...mods.dns, resolve4: (h, cb) => cb(null, [resolveTo]) };
    const guard = okGuard(order);
    guard.guardedLookup = makeGuardedLookup({ lookup: publicLookup });
    const route = loadTsRoute('app/api/scan/nuclear/route.ts', {
      'next/server': NEXT,
      '@/app/lib/ssrf-guard': guard,
      '@/app/lib/trace-redirects': { traceRedirects: async () => ({ chain: [], blocked: null }) },
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => { order.push('limiter'); return { allowed: true }; } }) },
      https: mods.https, http: mods.http, tls: mods.tls, dns, net: { Socket },
    });
    return { route, probes, dials };
  }

  it('nuclear: limiter before resolve; null body and non-string url are 400', async () => {
    const order = [];
    const { route } = loadNuclear({ resolveTo: '93.184.216.34', order });
    for (const body of [null, [], { url: 7 }]) assert.strictEqual((await route.POST(jsonReq(body))).status, 400);
    assert.deepStrictEqual(order, []);
    await route.POST(jsonReq({ url: 'https://example.com' }));
    assert.deepStrictEqual(order.slice(0, 2), ['limiter', 'resolve']);
  });
  it('nuclear: a second resolution that returns a private address is never connected to', async () => {
    const { route, probes } = loadNuclear({ resolveTo: '127.0.0.1', order: [] });
    const r = await route.POST(jsonReq({ url: 'https://rebind.example.com' }));
    assert.deepStrictEqual(probes, [], 'no TCP probe to the private address');
    assert.ok(r.body.findings.some((f) => f.title === 'Host resolves to a non-public address'));
  });
  it('nuclear: every HTTP request (timedHttp) and the TLS inspection carry the guarded lookup', async () => {
    const { route, dials } = loadNuclear({ resolveTo: '93.184.216.34', order: [] });
    await route.POST(jsonReq({ url: 'https://example.com' }));
    assert.ok(dials.length >= 2, `expected http and tls dials, saw ${dials.length}`);
    assert.deepStrictEqual(dials.filter((d) => !d.pinned), [], 'a socket was opened without lookup: guardedLookup');
  });
  it('nuclear: a rebinding name is refused at connect on the HTTP path too', async () => {
    const { dials, mods } = socketDoubles(rebindLookup);
    const order = [];
    const guard = okGuard(order);
    guard.guardedLookup = makeGuardedLookup({ lookup: rebindLookup });
    const route = loadTsRoute('app/api/scan/nuclear/route.ts', {
      'next/server': NEXT, '@/app/lib/ssrf-guard': guard,
      '@/app/lib/trace-redirects': { traceRedirects: async () => ({ chain: [], blocked: null }) },
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      https: mods.https, http: mods.http, tls: mods.tls, dns: { ...mods.dns, resolve4: (h, cb) => cb(null, ['93.184.216.34']) },
      net: { Socket: class extends EventEmitter { setTimeout() {} destroy() {} connect() { setImmediate(() => this.emit('connect')); } } },
    });
    await route.POST(jsonReq({ url: 'https://rebind.example.com' }));
    assert.ok(dials.length >= 2);
    for (const d of dials) { assert.strictEqual(d.pinned, true); assert.strictEqual(d.err, 'resolves-to-private-address'); }
  });
  it('nuclear control: a public second resolution is probed over guarded TLS/HTTP with zero raw TCP port scans', async () => {
    const { route, probes, dials } = loadNuclear({ resolveTo: '93.184.216.34', order: [] });
    await route.POST(jsonReq({ url: 'https://example.com' }));
    assert.deepStrictEqual(probes, [], 'raw TCP port probing must stay disabled on hosted public scans');
    assert.ok(dials.length >= 2 && dials.every((d) => d.pinned), 'public host must still be probed over guarded TLS/HTTP');
  });
});

describe('null JSON body on the other body-reading routes is a 400', () => {
  it('v1/scan', async () => {
    const calls = [];
    const route = loadTsRoute('app/api/v1/scan/route.ts', {
      'next/server': NEXT,
      '@/app/lib/api-key': { authenticateApiKey: async () => ({ ok: true, key: { id: 'k', tier_allowed: 'quick' } }), checkRateLimit: async () => null, recordApiCall: async (p) => { calls.push(p.statusCode); }, hasIdempotency: async () => null },
      '@/app/lib/scan-executor': {}, '@/app/lib/slack-notifier': {}, '@/app/lib/site-url': { siteUrl: () => 'https://x' },
    });
    const r = await route.POST(jsonReq(null, { headers: new Headers({ authorization: 'Bearer gt_live_x' }) }));
    assert.strictEqual(r.status, 400);
  });
});
