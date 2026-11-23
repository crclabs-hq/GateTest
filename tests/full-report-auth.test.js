'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const core = require('../website/app/lib/full-report-auth-core.js');
const { resolveFullReportAccess } = core;

test('admin request always gets fullReport, regardless of sessionId/Stripe', async () => {
  const result = await resolveFullReportAccess({
    isAdmin: true,
    sessionId: undefined,
    stripeSecretKey: '',
    fetchStripeSession: async () => { throw new Error('must not be called for admin'); },
  });
  assert.equal(result, true);
});

test('no sessionId and not admin → false, even if Stripe is configured', async () => {
  const result = await resolveFullReportAccess({
    isAdmin: false,
    sessionId: undefined,
    stripeSecretKey: 'sk_test_x',
    fetchStripeSession: async () => { throw new Error('must not be called without a sessionId'); },
  });
  assert.equal(result, false);
});

test('sessionId present but STRIPE_SECRET_KEY unset → false (cannot verify)', async () => {
  const result = await resolveFullReportAccess({
    isAdmin: false,
    sessionId: 'cs_test_123',
    stripeSecretKey: '',
    fetchStripeSession: async () => { throw new Error('must not be called without a key'); },
  });
  assert.equal(result, false);
});

test('a real paid Stripe session grants fullReport', async () => {
  const result = await resolveFullReportAccess({
    isAdmin: false,
    sessionId: 'cs_test_paid',
    stripeSecretKey: 'sk_test_x',
    // Paid is not enough any more: the session must be the website tier, for this site
    // (tests/paid-session.test.js drives the refusals).
    capability: 'full_report_web',
    url: 'https://example.com',
    fetchStripeSession: async (sessionId, key) => {
      assert.equal(sessionId, 'cs_test_paid');
      assert.equal(key, 'sk_test_x');
      return { payment_status: 'paid', metadata: { tier: 'web_scan', target_url: 'https://example.com' } };
    },
  });
  assert.equal(result, true);
});

test('an unpaid Stripe session (payment_status !== "paid") is rejected', async () => {
  const result = await resolveFullReportAccess({
    isAdmin: false,
    sessionId: 'cs_test_unpaid',
    stripeSecretKey: 'sk_test_x',
    fetchStripeSession: async () => ({ payment_status: 'unpaid' }),
  });
  assert.equal(result, false);
});

test('a client-supplied sessionId that Stripe has never heard of (empty response) is rejected', async () => {
  const result = await resolveFullReportAccess({
    isAdmin: false,
    sessionId: 'cs_made_up',
    stripeSecretKey: 'sk_test_x',
    fetchStripeSession: async () => ({}),
  });
  assert.equal(result, false);
});

test('a Stripe API error fails closed (no report), not open', async () => {
  const result = await resolveFullReportAccess({
    isAdmin: false,
    sessionId: 'cs_test_err',
    stripeSecretKey: 'sk_test_x',
    fetchStripeSession: async () => { throw new Error('network error'); },
  });
  assert.equal(result, false);
});

test('a non-string sessionId (e.g. client sends {sessionId: true}) is rejected before any network call', async () => {
  const result = await resolveFullReportAccess({
    isAdmin: false,
    sessionId: true,
    stripeSecretKey: 'sk_test_x',
    fetchStripeSession: async () => { throw new Error('must not be called for a non-string sessionId'); },
  });
  assert.equal(result, false);
});

// ── defaultFetchStripeSession is exported for the .ts wrapper to use ────
test('module exports defaultFetchStripeSession for production wiring', () => {
  assert.equal(typeof core.defaultFetchStripeSession, 'function');
});

// ── a hung Stripe never hangs the request: bounded, then fail closed ────
test('a hung Stripe lookup is destroyed at the timeout and the report stays locked (control: no hang, no pass)', async () => {
  const http = require('node:http');
  const https = require('node:https');
  const orig = https.request;
  const server = http.createServer(() => { /* never answers */ });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  https.request = (opts, cb) => http.request({ ...opts, hostname: '127.0.0.1', port: server.address().port }, cb);
  const origErr = console.error;
  console.error = () => {};
  try {
    const t0 = Date.now();
    const ok = await core.resolveFullReportAccess({
      isAdmin: false, sessionId: 'cs_test_hung', stripeSecretKey: 'sk_test_x',
      fetchStripeSession: (id, key) => core.defaultFetchStripeSession(id, key, 60),
    });
    assert.equal(ok, false);
    assert.ok(Date.now() - t0 < 1500);
  } finally {
    console.error = origErr;
    https.request = orig;
    server.closeAllConnections();
    await new Promise((res) => server.close(res));
  }
});
