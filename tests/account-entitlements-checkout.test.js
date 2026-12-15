'use strict';

// =============================================================================
// GT-C.6 pack purchase contract, both ends, on the REAL routes:
//   checkout: a pack SKU makes a Stripe session carrying metadata.product='pack', .sku and
//             .account, the account from the signed session and never the body; no session fails
//             closed (401, no Stripe call).
//   webhook:  a mode=payment ma-bundle session grants both M&A packs; a plain one-time scan
//             session is not routed to pack fulfilment (control).
// =============================================================================

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { startLocalPg } = require('./helpers/pg-local');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { runMigrations } = require('../website/app/lib/migrate/runner');
const { fromUrl } = require('../website/app/lib/migrate/adapter');
const gate = require('../website/app/lib/migrate/require-schema');
const core = require('../src/core/account-entitlements');
const realCatalog = require('../website/app/lib/product-catalog.ts');
const buildPackCheckoutParams = (a) => core.buildPackCheckoutParams({ catalog: realCatalog, ...a });

const NextResponse = { json: (body, init = {}) => ({ body, status: init.status ?? 200, json: async () => body }) };
const BASE = 'https://gatetest.example';

describe('buildPackCheckoutParams (pure)', () => {
  const real = require('../website/app/lib/product-catalog.ts');
  const open = { ...real, ALL_SKUS: real.ALL_SKUS.map((x) => (x.kind === 'ma-pack' || x.kind === 'ma-bundle' || x.kind === 'pack-suite' ? { ...x, sale: 'checkout' } : x)) };
  const build = (skuId, account) => buildPackCheckoutParams({ skuId, account, baseUrl: BASE, catalog: open });

  it('a one-time bundle is mode=payment with product, sku and account on the session and the payment intent', () => {
    const r = build('ma-bundle', 'Acme');
    assert.equal(r.ok, true);
    const p = new URLSearchParams(r.params);
    assert.equal(p.get('mode'), 'payment');
    for (const carrier of ['metadata', 'payment_intent_data[metadata]']) {
      assert.equal(p.get(`${carrier}[product]`), 'pack');
      assert.equal(p.get(`${carrier}[sku]`), 'ma-bundle');
      assert.equal(p.get(`${carrier}[account]`), 'acme');
    }
    assert.equal(p.get('line_items[0][price_data][unit_amount]'), '790000');
    assert.deepEqual(r.packs.sort(), ['mergers-dataroom', 'tech-dd-license']);
  });

  it('a monthly suite is mode=subscription and the metadata rides on subscription_data too', () => {
    const p = new URLSearchParams(build('agency-wp', 'acme').params);
    assert.equal(p.get('mode'), 'subscription');
    assert.equal(p.get('subscription_data[metadata][sku]'), 'agency-wp');
    assert.equal(p.get('line_items[0][price_data][recurring][interval]'), 'month');
  });

  it('fails closed: no account, a bad account, an unknown SKU and a non-pack SKU produce no session', () => {
    assert.equal(build('ma-bundle', '').status, 401);
    assert.equal(build('ma-bundle', undefined).status, 401);
    assert.equal(build('ma-bundle', '../etc').status, 401);
    assert.equal(build('no-such-sku', 'acme').status, 400);
    assert.equal(build('continuous', 'acme').status, 400);
    assert.equal(build('ma-bundle', 'acme').ok, true, 'control: the same SKU with an account is accepted');
  });
});

describe('sale mode gate', () => {
  it('contact and waitlist SKUs are refused with the mode named; checkout-mode SKUs are accepted (control)', () => {
    for (const [id, mode] of [['ma-bundle', 'contact'], ['tech-dd-license', 'contact'], ['mergers-dataroom', 'contact']]) {
      const r = buildPackCheckoutParams({ skuId: id, account: 'acme', baseUrl: BASE });
      assert.equal(r.ok, false, id);
      assert.equal(r.status, 400);
      assert.ok(r.error.includes(`sale mode: ${mode}`), r.error);
    }
    const real = require('../website/app/lib/product-catalog.ts');
    const waitlisted = { ...real, ALL_SKUS: real.ALL_SKUS.map((x) => (x.id === 'agency-wp' ? { ...x, sale: 'waitlist' } : x)) };
    const rw = buildPackCheckoutParams({ skuId: 'agency-wp', account: 'acme', baseUrl: BASE, catalog: waitlisted });
    assert.equal(rw.ok, false);
    assert.equal(rw.status, 400);
    assert.ok(rw.error.includes('sale mode: waitlist'), rw.error);
    for (const id of ['agency-wp', 'appsec-cloud', 'sovereign-compliance']) {
      assert.equal(buildPackCheckoutParams({ skuId: id, account: 'acme', baseUrl: BASE }).ok, true, id);
    }
    const open = { ...real, ALL_SKUS: real.ALL_SKUS.map((x) => (x.id === 'ma-bundle' ? { ...x, sale: 'checkout' } : x)) };
    assert.equal(buildPackCheckoutParams({ skuId: 'ma-bundle', account: 'acme', baseUrl: BASE, catalog: open }).ok, true);
  });
});

describe('POST /api/checkout with a pack sku (real route)', () => {
  let saved;
  const stripeBodies = [];
  const fakeHttps = {
    request: (_opts, cb) => {
      const handlers = {};
      const req = {
        on: (e, f) => { handlers[e] = f; return req; }, setTimeout: () => req, destroy: () => {},
        write: (b) => stripeBodies.push(b),
        end: () => {
          const res = { on: (e, f) => { if (e === 'data') f(Buffer.from(JSON.stringify({ id: 'cs_test_pack', url: 'https://checkout.stripe.example/x' }))); if (e === 'end') f(); return res; } };
          cb(res);
        },
      };
      return req;
    },
  };
  before(() => { saved = process.env.STRIPE_SECRET_KEY; process.env.STRIPE_SECRET_KEY = 'sk_test_' + 'x'.repeat(24); });
  after(() => { if (saved === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = saved; });
  beforeEach(() => { stripeBodies.length = 0; });

  const openCatalog = { ...realCatalog, ALL_SKUS: realCatalog.ALL_SKUS.map((x) => (x.id === 'ma-bundle' ? { ...x, sale: 'checkout' } : x)) };
  // Faithful to the GT-C.7 contract: no claimed receipt, no session (the real module is covered by checkout-consent-receipt tests).
  const consent = {
    withConsentParams: (p, extra) => { for (const [k, v] of Object.entries(extra)) p.set(k, v); return p; },
    consentRefusalBody: (e) => (e && e.code === 'consent_required' ? { error: 'Consent is required to continue', code: 'consent_required' } : null),
    createCheckoutSessionWithConsent: async (_sql, a) => {
      if (a.receiptId !== 'cr_ok' || a.tier !== 'ma-bundle' || a.tenantId !== 'checkout:sessionorg') throw Object.assign(new Error('consent required'), { code: 'consent_required' });
      return a.createSession({ 'metadata[consent_receipt_id]': a.receiptId });
    },
  };
  const post = (body, cookie, catalog = openCatalog, site = 'same-origin') => {
    const { POST } = loadTsRoute('app/api/checkout/route.ts', {
      '@/app/lib/product-catalog': catalog,
      'next/server': { NextResponse },
      https: fakeHttps,
      '@/app/lib/db': { getDb: () => ({}) },
      '@/app/lib/consent-receipt': consent,
      '@/app/lib/adoption-track': { trackFunnel: async () => {} },
      '@/app/lib/sales-pause': { salesPaused: () => false, salesPausedBody: () => ({}) },
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      '@/app/lib/db': { getDb: () => async (strings) => (String(strings && strings[0]).includes('account_checkout_claims') ? [{ pack_id: 'claimed' }] : []) },
      '@/app/lib/checkout-tiers': { TIERS: {} },
      '@/app/lib/format-price': { formatCents: () => '' },
      '@/app/lib/site-url': { SITE_URL: BASE },
      '@/app/lib/api-error': { publicError: () => ({}) },
      '@/app/lib/password-auth-http': { csrfOk: (r) => r.headers.get('sec-fetch-site') === 'same-origin' },
      '@/app/lib/customer-session': { CUSTOMER_COOKIE_NAME: 'gatetest_customer' },
      '@/app/lib/verified-account': { accountFromToken: (tok) => (tok === 'signed' ? { state: 'verified', email: 'a@b.c', login: 'SessionOrg', accessToken: null } : { state: 'signed_out' }) },
    });
    const req = { json: async () => body, headers: new Map([['sec-fetch-site', site]]), cookies: { get: () => (cookie ? { value: cookie } : undefined) } };
    return POST(req);
  };

  it('a cross-site pack request is a 403 before the cookie is read, and Stripe is never called (control: same-origin succeeds above)', async () => {
    const res = await post({ sku: 'ma-bundle', consentReceiptId: 'cr_ok' }, 'signed', openCatalog, 'cross-site');
    assert.equal(res.status, 403);
    assert.equal(stripeBodies.length, 0);
  });

  it('a contact-mode SKU is a visible 400 naming the mode, and Stripe is never called', async () => {
    const res = await post({ sku: 'ma-bundle', consentReceiptId: 'cr_ok' }, 'signed', realCatalog);
    assert.equal(res.status, 400);
    assert.match(res.body.error, /sale mode: contact/);
    assert.equal(stripeBodies.length, 0);
  });

  it('a signed-in customer buys a checkout-mode pack: metadata carries the SESSION account, the body account is ignored', async () => {
    const res = await post({ sku: 'ma-bundle', account: 'attacker', consentReceiptId: 'cr_ok' }, 'signed');
    assert.equal(res.status, 200);
    assert.equal(stripeBodies.length, 1);
    const p = new URLSearchParams(stripeBodies[0]);
    assert.equal(p.get('metadata[product]'), 'pack');
    assert.equal(p.get('metadata[sku]'), 'ma-bundle');
    assert.equal(p.get('metadata[account]'), 'sessionorg');
    assert.equal(p.get('mode'), 'payment');
    assert.equal(p.get('metadata[consent_receipt_id]'), 'cr_ok', 'the session carries the claimed receipt');
  });

  it('no consent receipt (or the wrong one): 400 consent_required and Stripe is never called; control above succeeds with a receipt', async () => {
    for (const body of [{ sku: 'ma-bundle' }, { sku: 'ma-bundle', consentReceiptId: 'cr_other' }]) {
      const res = await post(body, 'signed');
      assert.equal(res.status, 400);
      assert.equal(res.body.code, 'consent_required');
    }
    assert.equal(stripeBodies.length, 0);
  });

  it('no session: 401, a visible error, and Stripe is never called', async () => {
    const res = await post({ sku: 'ma-bundle', account: 'attacker' }, '');
    assert.equal(res.status, 401);
    assert.match(res.body.error, /Sign in/);
    assert.equal(stripeBodies.length, 0);
  });
});

describe('POST /api/checkout/consent with a pack sku (real route)', () => {
  const logged = [];
  const post = (body, cookie, catalog = realCatalog, site = 'same-origin') => {
    const { POST } = loadTsRoute('app/api/checkout/consent/route.ts', {
      'next/server': { NextResponse },
      '@/app/lib/product-catalog': { ...catalog, ALL_SKUS: catalog.ALL_SKUS.map((x) => (x.id === 'ma-bundle' ? { ...x, sale: 'checkout' } : x)) },
      '@/app/lib/checkout-tiers': { TIERS: { quick: {} } },
      '@/app/lib/sales-pause': { salesPaused: () => false, salesPausedBody: () => ({}) },
      '@/app/lib/db': { getDb: () => ({}) },
      '@lib/client-ip': { clientIp: () => 'unknown' },
      '@/app/lib/password-auth-http': { csrfOk: (r) => r.headers.get('sec-fetch-site') === 'same-origin' },
      '@/app/lib/customer-session': { CUSTOMER_COOKIE_NAME: 'gatetest_customer' },
      '@/app/lib/verified-account': { accountFromToken: (tok) => (tok === 'signed' ? { state: 'verified', login: 'SessionOrg' } : { state: 'signed_out' }) },
      '@/app/lib/consent-receipt': {
        NO_SLOP_TIER: 'no_slop_gate',
        validateConsentInput: () => ({ ok: true, errors: [] }),
        tenantIdForCheckout: () => { throw new Error('scan-tier tenant must not be used for a pack'); },
        recordConsentReceipt: async (_sql, a) => { logged.push(a); return { receiptId: 'cr_logged' }; },
      },
    });
    return POST({ json: async () => body, headers: new Map([['sec-fetch-site', site]]), cookies: { get: () => (cookie ? { value: cookie } : undefined) } });
  };
  beforeEach(() => { logged.length = 0; });

  it('a cross-site pack consent is a 403 and logs nothing (control: same-origin logs one, below)', async () => {
    const res = await post({ sku: 'ma-bundle' }, 'signed', realCatalog, 'cross-site');
    assert.equal(res.status, 403);
    assert.equal(logged.length, 0);
  });

  it('a signed-in pack purchase logs its receipt under the session account with tier = the SKU', async () => {
    const res = await post({ sku: 'ma-bundle', account: 'attacker' }, 'signed');
    assert.equal(res.status, 200);
    assert.equal(res.body.consentReceiptId, 'cr_logged');
    assert.equal(logged[0].tenantId, 'checkout:sessionorg');
    assert.equal(logged[0].tier, 'ma-bundle');
  });

  it('no session and an unknown SKU log nothing (control: a session with a pack SKU logs one)', async () => {
    assert.equal((await post({ sku: 'ma-bundle' }, '')).status, 401);
    assert.equal((await post({ sku: 'ma-bundle' }, 'signed')).status, 200);
    assert.equal((await post({ sku: 'nope' }, 'signed')).status, 400);
    assert.equal(logged.length, 1);
  });
});

const SECRET = 'whsec_pack_fixture';
const SCHEMA_DIR = path.join(__dirname, '..', 'website', 'migrations', 'schema');
describe('stripe webhook pack dispatch (real route, real PostgreSQL)', () => {
  let pg;
  let webhook;
  let scans;
  before(async () => {
    pg = startLocalPg();
    if (!pg.available) return;
    const adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
    assert.equal((await runMigrations(adapter, SCHEMA_DIR)).status, 'applied');
    gate.useAdapterForTests(adapter);
    process.env.STRIPE_WEBHOOK_SECRET = SECRET;
    scans = [];
    webhook = loadTsRoute('app/api/stripe-webhook/route.ts', {
      '@/app/lib/product-catalog': realCatalog,
      'next/server': { NextResponse, after: (fn) => { scans.push(fn); } },
      '../../lib/scan-executor': { runScanJob: async () => {} },
      '../../lib/server-spend-guard': { withPaidRun: async (_p, fn) => fn() },
      '../../lib/db': { getDb: () => pg.sql },
      '@/app/lib/db': { getDb: () => pg.sql },
    });
  });
  after(() => {
    gate.useAdapterForTests(null);
    delete process.env.STRIPE_WEBHOOK_SECRET;
    if (pg && pg.available) pg.stop();
  });
  const skip = (t) => { if (pg && pg.available) return false; t.skip(`NOT CHECKED: ${pg && pg.reason}`); return true; };
  let seq = 0;
  const send = (object) => {
    const event = { id: `evt_pack_${process.pid}_${++seq}`, type: 'checkout.session.completed', created: Math.floor(Date.now() / 1000), data: { object } };
    const t = Math.floor(Date.now() / 1000);
    const sig = crypto.createHmac('sha256', SECRET).update(`${t}.${JSON.stringify(event)}`).digest('hex');
    return webhook.POST({ text: async () => JSON.stringify(event), headers: new Headers({ 'stripe-signature': `t=${t},v1=${sig}` }) });
  };
  const granted = async (account) => (await pg.sql`SELECT pack_id FROM account_entitlements WHERE account_scope = ${account} AND status = 'active' ORDER BY pack_id`).map((r) => r.pack_id);

  it('a paid mode=payment ma-bundle session grants tech-dd-license and mergers-dataroom', async (t) => {
    if (skip(t)) return;
    const res = await send({ id: 'cs_ma_bundle_1', mode: 'payment', payment_status: 'paid', metadata: { product: 'pack', sku: 'ma-bundle', account: 'acme' } });
    assert.equal(res.status, 200);
    assert.equal(res.body.product, 'pack');
    assert.deepEqual(await granted('acme'), ['mergers-dataroom', 'tech-dd-license']);
  });

  it('an unpaid mode=payment pack session grants nothing (the money has not arrived)', async (t) => {
    if (skip(t)) return;
    const res = await send({ id: 'cs_ma_unpaid', mode: 'payment', payment_status: 'unpaid', metadata: { product: 'pack', sku: 'ma-bundle', account: 'unpaid-co' } });
    assert.equal(res.body.note, 'awaiting_payment');
    assert.deepEqual(await granted('unpaid-co'), []);
  });

  it('an unpaid subscription pack session grants nothing; the paid one grants (control pair)', async (t) => {
    if (skip(t)) return;
    const meta = (account) => ({ product: 'pack', sku: 'agency-wp', account });
    const unpaid = await send({ id: 'cs_sub_unpaid', mode: 'subscription', subscription: 'sub_pack_unpaid', payment_status: 'unpaid', metadata: meta('sub-unpaid-co') });
    assert.equal(unpaid.body.note, 'awaiting_payment');
    assert.deepEqual(await granted('sub-unpaid-co'), []);
    const paid = await send({ id: 'cs_sub_paid', mode: 'subscription', subscription: 'sub_pack_paid', payment_status: 'paid', metadata: meta('sub-paid-co') });
    assert.equal(paid.body.product, 'pack');
    assert.deepEqual(await granted('sub-paid-co'), ['ai-app-rescue', 'wordpress-agency', 'wordpress-plugin-cert']);
  });

  it('control: an ordinary one-time scan session is not routed to pack fulfilment', async (t) => {
    if (skip(t)) return;
    const res = await send({ id: 'cs_scan_1', mode: 'payment', payment_status: 'paid', metadata: { tier: 'quick', repo_url: 'https://github.com/acme/app', account: 'scanner-co' } });
    assert.notEqual(res.body.product, 'pack');
    assert.deepEqual(await granted('scanner-co'), []);
  });
});
