'use strict';

/**
 * Control-pair tests for GET /api/status paused-sales honesty and DB fail-closed behavior.
 *
 * - GATETEST_SALES_PAUSED=1 (or unset) without STRIPE_SECRET_KEY + healthy DB -> HTTP 200,
 *   ready: true, salesPaused: true, and (authenticated) stripe.mode === 'paused', warning === null.
 * - GATETEST_SALES_PAUSED=0 without STRIPE_SECRET_KEY + healthy DB -> HTTP 503 fail-closed,
 *   ready: false, salesPaused: false, missing_required includes STRIPE_SECRET_KEY.
 * - DB down (deep_db_not_ok) or unreadable critical health (deep_health_unreadable) -> HTTP 503
 *   fail-closed even when GATETEST_SALES_PAUSED=1 and all env vars are configured.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { loadHealthReader } = require('./helpers/platform-health-reader');

const nextServer = { NextResponse: { json: (body, init) => ({ status: (init && init.status) || 200, body }) } };
const R = (s) => ({ status: s, latencyMs: 1, reason: 'x' });
const ALL_OK = { db: R('ok'), queue: R('ok'), ai: R('ok') };

const REAL_BASE_ENV = {
  DATABASE_URL: 'postgres://app:s3cr3t-Zk81qpLm@db.internal:5432/gatetest',
  SESSION_SECRET: 'q8Zr1vK0pLmN4xW7cB2dF5gH9jT3yU6e',
  NEXT_PUBLIC_BASE_URL: 'https://gatetest.io',
  ANTHROPIC_API_KEY: 'sk-ant-' + 'api03-Zx81qpLmN4xW7cB2dF5gH9jT3yU6eR0',
};
const LIVE_STRIPE_KEY = 'sk_live_' + 'a1b2c3d4e5f6g7h8i9j0K1L2';
const TEST_STRIPE_KEY = 'sk_test_' + 'a1b2c3d4e5f6g7h8i9j0K1L2';

const MANAGED_KEYS = [
  'DATABASE_URL',
  'SESSION_SECRET',
  'NEXT_PUBLIC_BASE_URL',
  'ANTHROPIC_API_KEY',
  'AI_BASE_URL',
  'GATETEST_AI_MODE',
  'STRIPE_SECRET_KEY',
  'GATETEST_SALES_PAUSED',
  'GATETEST_STATUS_TOKEN',
  'VERCEL_ENV',
  'NODE_ENV',
];

async function withEnv(overrides, fn) {
  const saved = new Map();
  for (const key of MANAGED_KEYS) {
    saved.set(key, Object.prototype.hasOwnProperty.call(process.env, key) ? process.env[key] : undefined);
    delete process.env[key];
  }
  for (const [key, val] of Object.entries(overrides)) {
    if (val !== undefined) process.env[key] = val;
  }
  try {
    return await fn();
  } finally {
    for (const [key, val] of saved.entries()) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
}

function callStatus({ authed, health }) {
  return loadTsRoute('app/api/status/route.ts', {
    'next/server': nextServer,
    '@/app/lib/engine-build': { buildStamp: () => ({ version: '1.64.1', commit: 'a'.repeat(40), builtAt: '2026-12-14T00:00:00Z' }) },
    '@/app/lib/admin-auth': { isAdminRequestAsync: async () => false },
    '@/app/lib/admin-signin-posture': { adminSigninPosture: () => ({ note: 'fixture' }) },
    '@/app/lib/scan-worker': { isAuthorisedTick: () => authed },
    '@/app/lib/db': { getDb: () => ({}) },
    '@/app/lib/scan-queue-store': { getQueueStats: async () => ({ queued: 0, running: 0, done: 1, dead: 0 }) },
    '@/app/lib/platform-health-read': loadHealthReader(health),
  }).GET({ url: 'https://gatetest.io/api/status', headers: { get: () => null } });
}

describe('/api/status: paused sales honesty & fail-closed DB / live-sales controls', () => {
  it('POSITIVE: GATETEST_SALES_PAUSED=1 without STRIPE_SECRET_KEY + healthy DB -> 200 with salesPaused: true (unauthed + authed)', async () => {
    await withEnv({ ...REAL_BASE_ENV, GATETEST_SALES_PAUSED: '1' }, async () => {
      const anon = await callStatus({ authed: false, health: { required: ALL_OK } });
      assert.equal(anon.status, 200);
      assert.equal(anon.body.ready, true);
      assert.equal(anon.body.healthy, true);
      assert.equal(anon.body.salesPaused, true);
      assert.equal('stripe' in anon.body, false, 'unauthenticated body must not expose stripe detail');

      const authed = await callStatus({ authed: true, health: { required: ALL_OK } });
      assert.equal(authed.status, 200);
      assert.equal(authed.body.ready, true);
      assert.equal(authed.body.salesPaused, true);
      assert.deepEqual(authed.body.missing_required, []);
      assert.deepEqual(authed.body.stripe, { mode: 'paused', paused: true, warning: null });
    });
  });

  it('NEGATIVE CONTROL: GATETEST_SALES_PAUSED=0 without STRIPE_SECRET_KEY + healthy DB -> 503 fail-closed', async () => {
    await withEnv({ ...REAL_BASE_ENV, GATETEST_SALES_PAUSED: '0' }, async () => {
      const anon = await callStatus({ authed: false, health: { required: ALL_OK } });
      assert.equal(anon.status, 503);
      assert.equal(anon.body.ready, false);
      assert.equal(anon.body.salesPaused, false);

      const authed = await callStatus({ authed: true, health: { required: ALL_OK } });
      assert.equal(authed.status, 503);
      assert.equal(authed.body.ready, false);
      assert.equal(authed.body.salesPaused, false);
      assert.ok(
        authed.body.missing_required.some((m) => m.name === 'STRIPE_SECRET_KEY'),
        `expected STRIPE_SECRET_KEY in missing_required: ${JSON.stringify(authed.body.missing_required)}`,
      );
      assert.deepEqual(authed.body.stripe, { mode: 'unset', paused: false, warning: null });
    });
  });

  it('POSITIVE CONTROL: GATETEST_SALES_PAUSED=0 WITH real STRIPE_SECRET_KEY + healthy DB -> 200 live mode', async () => {
    await withEnv({ ...REAL_BASE_ENV, GATETEST_SALES_PAUSED: '0', STRIPE_SECRET_KEY: LIVE_STRIPE_KEY }, async () => {
      const authed = await callStatus({ authed: true, health: { required: ALL_OK } });
      assert.equal(authed.status, 200);
      assert.equal(authed.body.ready, true);
      assert.equal(authed.body.salesPaused, false);
      assert.deepEqual(authed.body.stripe, { mode: 'live', paused: false, warning: null });
    });
  });

  it('FAIL-CLOSED: DB down (deep_db_not_ok) -> 503 even when GATETEST_SALES_PAUSED=1 and env is ready', async () => {
    await withEnv({ ...REAL_BASE_ENV, GATETEST_SALES_PAUSED: '1' }, async () => {
      const dbDownHealth = { required: { ...ALL_OK, db: R('down') } };

      const anon = await callStatus({ authed: false, health: dbDownHealth });
      assert.equal(anon.status, 503);
      assert.equal(anon.body.ready, true);
      assert.equal(anon.body.healthy, false);
      assert.equal(anon.body.salesPaused, true);
      assert.ok(anon.body.healthReasons.includes('deep_db_not_ok'));

      const authed = await callStatus({ authed: true, health: dbDownHealth });
      assert.equal(authed.status, 503);
      assert.equal(authed.body.ready, true);
      assert.equal(authed.body.healthy, false);
      assert.ok(authed.body.healthReasons.includes('deep_db_not_ok'));
    });
  });

  it('FAIL-CLOSED: unreadable critical health (deep_health_unreadable) -> 503 even when sales paused', async () => {
    await withEnv({ ...REAL_BASE_ENV, GATETEST_SALES_PAUSED: '1' }, async () => {
      const anon = await callStatus({ authed: false, health: { throws: true } });
      assert.equal(anon.status, 503);
      assert.equal(anon.body.healthy, false);
      assert.ok(anon.body.healthReasons.includes('deep_health_unreadable'));
    });
  });

  it('CONTROL PAIR: production test key warns only when live sales are enabled, never while sales are paused', async () => {
    await withEnv({
      ...REAL_BASE_ENV,
      NODE_ENV: 'production',
      GATETEST_SALES_PAUSED: '1',
      STRIPE_SECRET_KEY: TEST_STRIPE_KEY,
    }, async () => {
      const pausedRes = await callStatus({ authed: true, health: { required: ALL_OK } });
      assert.equal(pausedRes.status, 200);
      assert.deepEqual(pausedRes.body.stripe, { mode: 'paused', paused: true, warning: null });
    });

    await withEnv({
      ...REAL_BASE_ENV,
      NODE_ENV: 'production',
      GATETEST_SALES_PAUSED: '0',
      STRIPE_SECRET_KEY: TEST_STRIPE_KEY,
    }, async () => {
      const openRes = await callStatus({ authed: true, health: { required: ALL_OK } });
      assert.equal(openRes.status, 200);
      assert.equal(openRes.body.stripe.mode, 'test');
      assert.equal(openRes.body.stripe.paused, false);
      assert.match(openRes.body.stripe.warning, /TEST mode in production/);
    });
  });
});
