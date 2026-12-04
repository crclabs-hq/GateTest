'use strict';

const { describe, it } = require('node:test');
const assert = require('assert');
const { COMPONENT_NAMES, summarisePublicStatus } = require('../website/app/lib/public-status.js');
const {
  REQUIRED_COMPONENTS, SAFE_ERROR_DETAIL, detectPublicStatusLeaks,
  sanitizePublicStatusMessage, evaluatePublicStatusSnapshot, verifyPublicStatusResponseContract,
} = require('../src/core/public-status-integrity');

const NOW = Date.parse('2026-12-04T12:00:00.000Z');
const FRESH_TS = new Date(NOW - 30_000).toISOString();
const STALE_TS = new Date(NOW - 360_000).toISOString();

function makeHealthyProbes(overrides = {}) {
  return REQUIRED_COMPONENTS.map((component) => ({
    component, ok: true, latencyMs: 42, checkedAt: FRESH_TS, error: null, ...(overrides[component] || {}),
  }));
}

function makeHealthyPublicSummary() {
  const recent = { checked: true, window_hours: 24, dead: 0, done: 5, last_completed_at: FRESH_TS, last_dead_at: null };
  return summarisePublicStatus({
    now: NOW,
    build: { version: '1.61.1', commit: 'e101d517abcdef0123456789abcdef0123456789', builtAt: FRESH_TS },
    readiness: { ready: true, healthReasons: [], healthNotes: [], missing_required: [], missing_important: [], invalid_placeholders: [] },
    queue: { queued: 0, running: 1, done: 10, dead: 0, oldest_queued_age_s: null, recent },
    worker: { lastActivityAt: FRESH_TS }, webhooks: { configured: true, lastDeliveryAt: FRESH_TS },
    mcp: { reachable: true, status: 405 }, payments: { mode: 'live', webhookConfigured: true, production: true },
  });
}

describe('GT-F.52 alignment with website/app/lib/public-status.js', () => {
  it('aligns required component names 1-to-1 and verifies real summarisePublicStatus outputs', () => {
    assert.deepStrictEqual([...REQUIRED_COMPONENTS], [...COMPONENT_NAMES]);
    const liveOk = verifyPublicStatusResponseContract({ httpStatus: 200, headers: { 'cache-control': 'no-store' }, body: JSON.stringify(makeHealthyPublicSummary()) }, { now: NOW });
    assert.deepStrictEqual([liveOk.ok, liveOk.status], [true, 'PASSED']);
    const liveUnknown = verifyPublicStatusResponseContract({ httpStatus: 200, headers: { 'Cache-Control': 'no-store' }, body: JSON.stringify(summarisePublicStatus({ now: NOW })) }, { now: NOW });
    assert.deepStrictEqual([liveUnknown.ok, liveUnknown.status], [true, 'PASSED']);
  });
});

describe('GT-F.52 evaluatePublicStatusSnapshot — control pairs', () => {
  it('returns operational/PASSED when all required components are fresh and ok', () => {
    const snap = evaluatePublicStatusSnapshot(makeHealthyProbes(), { now: NOW, maxProbeAgeMs: 300_000 });
    assert.deepStrictEqual([snap.overall, snap.publicOverall, snap.status], ['operational', 'operational', 'PASSED']);
    assert.deepStrictEqual([snap.missingComponents, snap.staleComponents, snap.failedComponents], [[], [], []]);
  });

  it('never fakes operational on stale probes, missing components, or unreadable probe store', () => {
    const staleSnap = evaluatePublicStatusSnapshot(
      makeHealthyProbes({ 'Scan worker': { checkedAt: STALE_TS } }),
      { now: NOW, maxProbeAgeMs: 300_000 },
    );
    assert.strictEqual(staleSnap.overall, 'unknown');
    assert.strictEqual(staleSnap.status, 'NOT CHECKED');
    assert.deepStrictEqual(staleSnap.staleComponents, ['Scan worker']);

    const missingSnap = evaluatePublicStatusSnapshot(
      makeHealthyProbes().filter((p) => p.component !== 'Payments'),
      { now: NOW },
    );
    assert.strictEqual(missingSnap.overall, 'unknown');
    assert.strictEqual(missingSnap.status, 'NOT CHECKED');
    assert.deepStrictEqual(missingSnap.missingComponents, ['Payments']);

    for (const unreadable of [null, undefined, { error: 'db unreachable' }, []]) {
      const snap = evaluatePublicStatusSnapshot(unreadable, { now: NOW });
      assert.strictEqual(snap.overall, 'unknown');
      assert.strictEqual(snap.status, 'NOT CHECKED');
    }
  });

  it('classifies degraded vs major_outage honestly and redacts internal failure details', () => {
    const degraded = evaluatePublicStatusSnapshot(
      makeHealthyProbes({
        'AI-assisted features': { ok: false, error: 'connect ECONNREFUSED 10.0.1.42:5432 Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sigTokenValue123' },
      }),
      { now: NOW },
    );
    assert.strictEqual(degraded.overall, 'degraded');
    assert.strictEqual(degraded.publicOverall, 'partial');
    assert.strictEqual(degraded.status, 'BLOCKED');
    assert.deepStrictEqual(detectPublicStatusLeaks(degraded), []);

    const outage = evaluatePublicStatusSnapshot(
      makeHealthyProbes({
        API: { ok: false, error: 'postgres://admin:p4ss@db.internal:5432/gt\n    at query (/opt/gatetest/src/db.js:12:4)' },
      }),
      { now: NOW },
    );
    assert.strictEqual(outage.overall, 'major_outage');
    assert.strictEqual(outage.publicOverall, 'major');
    assert.strictEqual(outage.status, 'BLOCKED');
    assert.deepStrictEqual(detectPublicStatusLeaks(outage), []);
  });

  it('prefers latest probe timestamp and fails closed on future skew or non-boolean ok', () => {
    const dupes = [...makeHealthyProbes(), { component: 'api', ok: true, latencyMs: 19, checkedAt: new Date(NOW - 5_000).toISOString() }];
    const fresh = evaluatePublicStatusSnapshot(dupes, { now: NOW });
    assert.strictEqual(fresh.overall, 'operational');
    assert.strictEqual(fresh.components.find((c) => c.name === 'API').latencyMs, 19);

    const bad = evaluatePublicStatusSnapshot(
      makeHealthyProbes({ Website: { checkedAt: new Date(NOW + 120_000).toISOString() }, API: { ok: 'yes' } }),
      { now: NOW },
    );
    assert.strictEqual(bad.overall, 'unknown');
    assert.strictEqual(bad.status, 'NOT CHECKED');
  });
});

describe('GT-F.52 sanitizePublicStatusMessage — control pairs', () => {
  it('preserves safe prose and strips IPs, connection URLs, paths, stack traces, tokens, and env vars', () => {
    assert.strictEqual(sanitizePublicStatusMessage('Health probe timed out after 5 seconds.'), 'Health probe timed out after 5 seconds.');
    const samples = [
      'Failed at postgres://user:pass@db.internal:5432/app via 10.0.1.9:5432',
      'redis://:topsecret@127.0.0.1:6379/0 refused on fe80::1',
      'Token error: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.sigTokenValue123 and sk_test_fakeTokenValue1234',
      'Read failed at /opt/gatetest/src/db.js and C:\\srv\\app\\db.js using DATABASE_URL\n    at load (/opt/gatetest/src/db.js:10:2)',
      new Error('Crash on CRON_SECRET\n    at handler (/app/server.js:88:9)'),
    ];
    for (const raw of samples) {
      const clean = sanitizePublicStatusMessage(raw);
      assert.deepStrictEqual(detectPublicStatusLeaks(clean), [], `leak remained in: ${clean}`);
      for (const secret of ['10.0.1.9', '127.0.0.1', 'fe80::1', 'postgres://', 'redis://', 'topsecret', 'eyJhbG', 'sk_test_', '/opt/gatetest', 'C:\\srv', 'DATABASE_URL', 'CRON_SECRET', 'at load']) {
        assert.ok(!clean.includes(secret), `found "${secret}" in "${clean}"`);
      }
    }
    assert.strictEqual(sanitizePublicStatusMessage(''), SAFE_ERROR_DETAIL);
    assert.strictEqual(sanitizePublicStatusMessage(null), SAFE_ERROR_DETAIL);
    assert.strictEqual(sanitizePublicStatusMessage('postgres://u:p@10.0.0.1:5432/db'), SAFE_ERROR_DETAIL);
  });
});

describe('GT-F.52 verifyPublicStatusResponseContract — control pairs', () => {
  it('passes valid fresh responses with no-store or max-age <= 30 and honest non-200 outage/readiness', () => {
    const snap = evaluatePublicStatusSnapshot(makeHealthyProbes(), { now: NOW });
    const okNoStore = verifyPublicStatusResponseContract({ httpStatus: 200, headers: { 'cache-control': 'no-store' }, body: snap }, { now: NOW });
    assert.deepStrictEqual({ ok: okNoStore.ok, status: okNoStore.status, violations: okNoStore.violations }, { ok: true, status: 'PASSED', violations: [] });

    const headersLike = { get: (k) => (k.toLowerCase() === 'cache-control' ? 'public, max-age=30' : null) };
    const okShortCache = verifyPublicStatusResponseContract({ httpStatus: 200, headers: headersLike, body: JSON.stringify(snap) }, { now: NOW });
    assert.strictEqual(okShortCache.ok, true);

    const outage = evaluatePublicStatusSnapshot(makeHealthyProbes({ API: { ok: false, error: 'DB down' } }), { now: NOW });
    assert.strictEqual(verifyPublicStatusResponseContract({ httpStatus: 503, headers: { 'cache-control': 'no-store' }, body: outage }, { now: NOW }).ok, true);
    assert.strictEqual(verifyPublicStatusResponseContract(
      { httpStatus: 503, headers: { 'cache-control': 'no-store' }, body: { alive: true, ready: false, healthy: false, healthReasons: ['missing_config'], checked_at: FRESH_TS } },
      { now: NOW },
    ).ok, true);
  });

  it('blocks stale/immutable caching, leaked secrets, invalid JSON, and dishonest status alignment', () => {
    const snap = evaluatePublicStatusSnapshot(makeHealthyProbes(), { now: NOW });
    const badCache = verifyPublicStatusResponseContract({ httpStatus: 200, headers: { 'Cache-Control': 'public, max-age=3600, immutable' }, body: snap });
    assert.strictEqual(badCache.status, 'BLOCKED');
    assert.ok(badCache.violations.includes('cache-control-immutable') && badCache.violations.includes('cache-control-too-long'));
    assert.ok(verifyPublicStatusResponseContract({ httpStatus: 200, headers: {}, body: snap }).violations.includes('cache-control-missing'));

    const leaky = verifyPublicStatusResponseContract({
      httpStatus: 503,
      headers: { 'cache-control': 'no-store' },
      body: { overall: 'major_outage', components: [{ name: 'API', state: 'down', detail: 'Failed at postgres://u:p@10.0.0.2:5432/db' }], checkedAt: FRESH_TS },
    });
    assert.strictEqual(leaky.status, 'BLOCKED');
    assert.ok(leaky.violations.includes('leaked-internal-detail') && leaky.leakedCategories.includes('connection-url') && leaky.leakedCategories.includes('internal-ip'));

    const non200Green = verifyPublicStatusResponseContract({ httpStatus: 503, headers: { 'cache-control': 'no-store' }, body: snap });
    assert.ok(non200Green.violations.includes('status-mismatch-non200-operational'));

    const dishonestGreen = verifyPublicStatusResponseContract({
      httpStatus: 200, headers: { 'cache-control': 'no-store' },
      body: { overall: 'operational', components: [{ name: 'API', state: 'unknown', detail: 'unknown' }], checkedAt: STALE_TS },
    }, { now: NOW, maxProbeAgeMs: 300_000 });
    assert.ok(dishonestGreen.violations.includes('dishonest-operational-with-unknown-component') && dishonestGreen.violations.includes('stale-status-snapshot'));

    const dishonest200NotReady = verifyPublicStatusResponseContract({
      httpStatus: 200, headers: { 'cache-control': 'no-store' }, body: { alive: true, ready: false, healthy: false, healthReasons: [] },
    });
    assert.ok(dishonest200NotReady.violations.includes('status-mismatch-200-not-ready') && dishonest200NotReady.violations.includes('unexplained-unhealthy'));

    const badJson = verifyPublicStatusResponseContract({
      httpStatus: 500, headers: { 'cache-control': 'no-store' }, body: 'Error: crash\n    at run (/opt/gatetest/app.js:12:4)',
    });
    assert.ok(badJson.violations.includes('invalid-json') && badJson.violations.includes('leaked-internal-detail'));
    assert.strictEqual(verifyPublicStatusResponseContract(null).status, 'NOT CHECKED');
  });
});
