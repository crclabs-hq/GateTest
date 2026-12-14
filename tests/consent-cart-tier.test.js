'use strict';

/**
 * GT-C.7 / GT-C.8 control-pair tests for `tier: "cart"` on POST /api/checkout/consent
 * paired end-to-end with POST /api/checkout ({ skus: [...] }) through the real
 * website/app/lib/consent-receipt.js claim flow (and real PostgreSQL when available).
 */

const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadTsRoute } = require('./helpers/load-ts-route');
const schemaLedger = require('./helpers/schema-ledger');
const { startLocalPg } = require('./helpers/pg-local');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const gate = require('../website/app/lib/migrate/require-schema');
const cr = require('../website/app/lib/consent-receipt');
const realCatalog = require('../website/app/lib/product-catalog.ts');

const NextResponse = { json: (body, init = {}) => ({ body, status: init.status ?? 200, headers: init.headers || {}, json: async () => body }) };
const BASE = 'https://gatetest.example';
const GOOD = { termsAccepted: true, businessInTrade: 'business', immediateDeliveryWaiver: true, termsVersion: cr.CURRENT_TERMS_VERSION };

/** Stateful fake of checkout_consent_receipts + account_checkout_claims for end-to-end route pairing. */
function makeStore() {
  const rows = new Map();
  const sql = (strings, ...values) => ({ text: strings.join('?'), values });
  sql.transaction = async (fn) => fn(sql).map((q) => {
    if (q.text.includes('set_config')) return [{ ok: 1 }];
    if (q.text.includes('INSERT INTO checkout_consent_receipts')) {
      const [id, tenant, tier, ver, trade] = q.values;
      rows.set(id, { id, tenant, tier, ver, trade, consumed: false, session: null });
      return [{ receipt_id: id, created_at: 'now' }];
    }
    if (q.text.includes('SET consumed_at = NOW()')) {
      const [id, tenant, tier] = q.values;
      const r = rows.get(id);
      if (!r || r.tenant !== tenant || r.tier !== tier || r.consumed) return [];
      r.consumed = true;
      return [{ receipt_id: id, business_in_trade: r.trade, terms_version: r.ver }];
    }
    if (q.text.includes('SET consumed_at = NULL')) { rows.get(q.values[0]).consumed = false; return []; }
    if (q.text.includes('SET stripe_session_id')) { rows.get(q.values[1]).session = q.values[0]; return []; }
    throw new Error(`unexpected SQL: ${q.text}`);
  });
  return { sql, rows };
}

describe('POST /api/checkout/consent with tier="cart" -> POST /api/checkout ({ skus }) end-to-end', () => {
  let savedKey;
  let store;
  const stripeBodies = [];
  const fakeHttps = {
    request: (_opts, cb) => {
      const req = {
        on: () => req, setTimeout: () => req, destroy: () => {},
        write: (b) => stripeBodies.push(b),
        end: () => {
          const res = {
            on: (e, f) => {
              if (e === 'data') f(Buffer.from(JSON.stringify({ id: 'cs_test_cart_consent', url: 'https://checkout.stripe.example/c' })));
              if (e === 'end') f();
              return res;
            },
          };
          cb(res);
        },
      };
      return req;
    },
  };

  const accounts = {
    signed: { state: 'verified', email: 'a@b.c', login: 'SessionOrg', accessToken: null },
    other: { state: 'verified', email: 'o@b.c', login: 'OtherOrg', accessToken: null },
    bad: { state: 'verified', email: 'x@b.c', login: '../etc', accessToken: null },
  };
  const accountFromToken = (tok) => accounts[tok] || { state: 'signed_out' };
  const sharedMocks = () => ({
    'next/server': { NextResponse },
    '@/app/lib/product-catalog': realCatalog,
    '@/app/lib/checkout-tiers': { TIERS: { quick: { name: 'Quick Scan' } } },
    '@/app/lib/sales-pause': { salesPaused: () => false, salesPausedBody: () => ({ paused: true }) },
    '@/app/lib/db': { getDb: () => store.sql },
    '@lib/client-ip': { clientIp: () => '203.0.113.10' },
    '@/app/lib/password-auth-http': { csrfOk: (r) => r.headers.get('sec-fetch-site') === 'same-origin' },
    '@/app/lib/customer-session': { CUSTOMER_COOKIE_NAME: 'gatetest_customer' },
    '@/app/lib/verified-account': { accountFromToken },
    '@/app/lib/consent-receipt': cr,
  });

  const postConsent = (body, cookie = 'signed', site = 'same-origin') => {
    const { POST } = loadTsRoute('app/api/checkout/consent/route.ts', sharedMocks());
    return POST({
      json: async () => body,
      headers: new Map([['sec-fetch-site', site], ['user-agent', 'gt-test']]),
      cookies: { get: () => (cookie ? { value: cookie } : undefined) },
    });
  };

  const postCheckout = (body, cookie = 'signed', site = 'same-origin') => {
    const { POST } = loadTsRoute('app/api/checkout/route.ts', {
      ...sharedMocks(),
      https: fakeHttps,
      '@/app/lib/adoption-track': { trackFunnel: async () => {} },
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      '@/app/lib/format-price': { formatCents: () => '' },
      '@/app/lib/site-url': { SITE_URL: BASE },
      '@/app/lib/api-error': { publicError: () => ({}) },
    });
    return POST({
      json: async () => body,
      headers: new Map([['sec-fetch-site', site]]),
      cookies: { get: () => (cookie ? { value: cookie } : undefined) },
    });
  };

  before(() => { savedKey = process.env.STRIPE_SECRET_KEY; process.env.STRIPE_SECRET_KEY = 'sk_test_' + 'x'.repeat(24); });
  after(() => { if (savedKey === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = savedKey; });
  beforeEach(() => { schemaLedger.at(23); store = makeStore(); stripeBodies.length = 0; });
  afterEach(() => { schemaLedger.reset(); });

  it('positive control: tier="cart" with skus logs under session tenant and unlocks POST /api/checkout ({ skus: ["quick"] })', async () => {
    const cRes = await postConsent({ ...GOOD, tier: 'cart', skus: ['quick'], account: 'attacker' }, 'signed');
    assert.equal(cRes.status, 200);
    assert.match(cRes.body.consentReceiptId, /^cr_/);
    const saved = store.rows.get(cRes.body.consentReceiptId);
    assert.equal(saved.tenant, 'checkout:sessionorg', 'session login wins over body.account');
    assert.equal(saved.tier, 'cart');

    const ckRes = await postCheckout({ skus: ['quick'], consentReceiptId: cRes.body.consentReceiptId }, 'signed');
    assert.equal(ckRes.status, 200);
    assert.equal(stripeBodies.length, 1);
    const params = new URLSearchParams(stripeBodies[0]);
    assert.equal(params.get('metadata[consent_receipt_id]'), cRes.body.consentReceiptId);
    assert.equal(params.get('metadata[skus]'), 'quick');
    assert.equal(params.get('metadata[account]'), 'sessionorg');
    assert.equal(saved.session, 'cs_test_cart_consent');
  });

  it('positive control: tier="cart" without skus (clickwrap target shape) also succeeds and matches checkout claim', async () => {
    const cRes = await postConsent({ ...GOOD, tier: 'cart' }, 'signed');
    assert.equal(cRes.status, 200);
    const ckRes = await postCheckout({ skus: ['quick'], consentReceiptId: cRes.body.consentReceiptId }, 'signed');
    assert.equal(ckRes.status, 200);
    assert.equal(stripeBodies.length, 1);
  });

  it('negative controls: unknown, empty, traversal, prototype-key, or non-string tiers return 400 Invalid tier and log nothing', async () => {
    for (const badTier of ['invalid', '', '../cart', 'CART', 'cart ', 'toString', 'constructor', null, 123, undefined]) {
      const res = await postConsent({ ...GOOD, tier: badTier }, 'signed');
      assert.equal(res.status, 400, `expected 400 for tier=${JSON.stringify(badTier)}`);
      assert.equal(res.body.error, 'Invalid tier', `expected Invalid tier for tier=${JSON.stringify(badTier)}`);
      assert.equal(res.body.code, 'invalid_request');
    }
    assert.equal(store.rows.size, 0);
  });

  it('negative controls: cross-site cart consent is 403, signed-out or bad-scope is 401, incomplete consent is 400; zero rows written', async () => {
    assert.equal((await postConsent({ ...GOOD, tier: 'cart' }, 'signed', 'cross-site')).status, 403);
    const signedOut = await postConsent({ ...GOOD, tier: 'cart' }, '');
    assert.equal(signedOut.status, 401);
    assert.equal(signedOut.body.code, 'sign_in_required');
    const badScope = await postConsent({ ...GOOD, tier: 'cart' }, 'bad');
    assert.equal(badScope.status, 401);
    assert.equal(badScope.body.code, 'sign_in_required');
    const unchecked = await postConsent({ ...GOOD, termsAccepted: false, tier: 'cart' }, 'signed');
    assert.equal(unchecked.status, 400);
    assert.equal(unchecked.body.code, 'consent_required');
    assert.equal(store.rows.size, 0);
  });

  it('negative controls: cart receipt cannot be claimed by another account or replayed twice (zero extra Stripe calls)', async () => {
    const cRes = await postConsent({ ...GOOD, tier: 'cart', skus: ['quick'] }, 'signed');
    assert.equal(cRes.status, 200);
    const receiptId = cRes.body.consentReceiptId;

    const stolen = await postCheckout({ skus: ['quick'], consentReceiptId: receiptId }, 'other');
    assert.equal(stolen.status, 400);
    assert.equal(stolen.body.code, 'consent_required');
    assert.equal(stripeBodies.length, 0);

    const ok = await postCheckout({ skus: ['quick'], consentReceiptId: receiptId }, 'signed');
    assert.equal(ok.status, 200);
    assert.equal(stripeBodies.length, 1);

    const replay = await postCheckout({ skus: ['quick'], consentReceiptId: receiptId }, 'signed');
    assert.equal(replay.status, 400);
    assert.equal(replay.body.code, 'consent_required');
    assert.equal(stripeBodies.length, 1);
  });
});

describe('tier="cart" consent receipt round-trip on real PostgreSQL schema (0023)', () => {
  let pg;
  const SCHEMA_DIR = path.join(__dirname, '..', 'website', 'migrations', 'schema');
  before(async () => {
    pg = startLocalPg();
    if (!pg.available) return;
    const adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
    assert.equal((await runMigrations(adapter, SCHEMA_DIR)).status, 'applied');
    gate.useAdapterForTests(adapter);
  });
  after(() => {
    gate.useAdapterForTests(null);
    if (pg && pg.available) pg.stop();
  });

  it('records and claims a tier="cart" receipt under checkout:<scope> with zero constraint errors, and refuses wrong tier', async (t) => {
    if (!pg || !pg.available) { t.skip(`NOT CHECKED: ${pg && pg.reason}`); return; }
    const { receiptId } = await cr.recordConsentReceipt(pg.sql, {
      tenantId: 'checkout:sessionorg', tier: 'cart', input: GOOD, ip: '203.0.113.10', userAgent: 'gt-test',
    });
    assert.match(receiptId, /^cr_/);
    assert.equal(await cr.claimConsentReceipt(pg.sql, { tenantId: 'checkout:sessionorg', tier: 'quick', receiptId }), false);
    assert.equal(await cr.claimConsentReceipt(pg.sql, { tenantId: 'checkout:otherorg', tier: 'cart', receiptId }), false);
    assert.equal(await cr.claimConsentReceipt(pg.sql, { tenantId: 'checkout:sessionorg', tier: 'cart', receiptId }), true);
    assert.equal(await cr.claimConsentReceipt(pg.sql, { tenantId: 'checkout:sessionorg', tier: 'cart', receiptId }), false);
  });
});
