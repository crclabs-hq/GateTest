'use strict';

// =============================================================================
// GT-C.8: account catalog, multi-item cart (one subscription session), prorated add-ons.
//   pure builder, real /api/checkout route (https mocked), real add-on route logic against a mocked
//   Stripe, the real webhook on local PostgreSQL, and the catalog view/markup. Test-mode values only.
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
const { buildCartCheckoutParams } = require('../website/app/lib/pack-checkout');
const { addPackToSubscription } = require('../website/app/lib/pack-addon');
const { buildCatalogView } = require('../website/app/lib/account-catalog-view');
const store = require('../website/app/lib/account-entitlements-store');

const NextResponse = { json: (body, init = {}) => ({ body, status: init.status ?? 200, json: async () => body }) };
const BASE = 'https://gatetest.example';
const real = require('../website/app/lib/product-catalog.ts');
const OPEN_IDS = new Set(['tech-dd-license', 'mergers-dataroom', 'agency-wp', 'appsec-cloud']);
const open = { ...real, ALL_SKUS: real.ALL_SKUS.map((x) => (OPEN_IDS.has(x.id) ? { ...x, sale: 'checkout' } : x)) };
const build = (skus, account = 'acme', catalog = open) => buildCartCheckoutParams({ skus, account, baseUrl: BASE, catalog });

describe('buildCartCheckoutParams (pure)', () => {
  it('two monthly packs plus one one-time audit is ONE subscription session with the catalog prices', () => {
    const r = build(['agency-wp', 'appsec-cloud', 'quick']);
    assert.equal(r.ok, true);
    const p = new URLSearchParams(r.params);
    assert.equal(p.get('mode'), 'subscription');
    assert.equal(p.get('metadata[product]'), 'pack');
    assert.equal(p.get('metadata[skus]'), 'agency-wp,appsec-cloud,quick');
    assert.equal(p.get('metadata[account]'), 'acme');
    assert.equal(p.get('subscription_data[metadata][skus]'), 'agency-wp,appsec-cloud,quick');
    assert.equal(p.get('line_items[0][price_data][unit_amount]'), String(real.sku('agency-wp').priceCents));
    assert.equal(p.get('line_items[0][price_data][recurring][interval]'), 'month');
    assert.equal(p.get('line_items[1][price_data][unit_amount]'), String(real.sku('appsec-cloud').priceCents));
    assert.equal(p.get('line_items[2][price_data][unit_amount]'), String(real.sku('quick').priceCents));
    assert.equal(p.get('line_items[2][price_data][recurring][interval]'), null, 'the audit is a one-time line on the first invoice');
    assert.equal(p.get('line_items[3][quantity]'), null);
    assert.ok(r.packs.includes('wordpress-agency'));
  });

  it('an all-one-time cart is mode=payment (control)', () => {
    const p = new URLSearchParams(build(['quick', 'tech-dd-license']).params);
    assert.equal(p.get('mode'), 'payment');
    assert.equal(p.get('payment_intent_data[metadata][skus]'), 'quick,tech-dd-license');
  });

  it('refusals: empty, non-array, duplicate, unknown, non-cart kind, non-checkout mode, mixed intervals, no account', () => {
    assert.equal(build([]).status, 400);
    assert.equal(build('agency-wp').status, 400);
    assert.match(build(['quick', 'quick']).error, /Duplicate/);
    assert.equal(build(['nope']).status, 400);
    assert.equal(build(['continuous']).status, 400, 'an add-on subscription is not a cart line');
    const closed = build(['ma-bundle'], 'acme', real);
    assert.equal(closed.status, 400);
    assert.match(closed.error, /sale mode: contact/);
    const yearly = { ...open, ALL_SKUS: open.ALL_SKUS.map((x) => (x.id === 'appsec-cloud' ? { ...x, interval: 'year' } : x)) };
    const mixed = build(['agency-wp', 'appsec-cloud'], 'acme', yearly);
    assert.equal(mixed.status, 400);
    assert.match(mixed.error, /cannot share one subscription/);
    assert.equal(build(['quick'], '').status, 401);
    assert.equal(build(['quick'], '../x').status, 401);
    assert.equal(build(['quick']).ok, true, 'control');
  });
});

describe('POST /api/checkout with a cart (real route)', () => {
  let saved;
  const stripeBodies = [];
  const fakeHttps = { request: (_o, cb) => {
    const req = { on: () => req, setTimeout: () => req, destroy: () => {}, write: (b) => stripeBodies.push(b),
      end: () => { const res = { on: (e, f) => { if (e === 'data') f(Buffer.from(JSON.stringify({ id: 'cs_test_cart', url: 'https://checkout.stripe.example/c' }))); if (e === 'end') f(); return res; } }; cb(res); } };
    return req;
  } };
  before(() => { saved = process.env.STRIPE_SECRET_KEY; process.env.STRIPE_SECRET_KEY = 'sk_test_' + 'x'.repeat(24); });
  after(() => { if (saved === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = saved; });
  beforeEach(() => { stripeBodies.length = 0; });
  const pc = require('../website/app/lib/pack-checkout');
  const post = (body, cookie, paused = false) => {
    const { POST } = loadTsRoute('app/api/checkout/route.ts', {
      '@/app/lib/pack-checkout': { buildPackCheckoutParams: pc.buildPackCheckoutParams, buildCartCheckoutParams: (a) => pc.buildCartCheckoutParams({ ...a, catalog: open }) },
      'next/server': { NextResponse }, https: fakeHttps,
      '@/app/lib/adoption-track': { trackFunnel: async () => {} },
      '@/app/lib/sales-pause': { salesPaused: () => paused, salesPausedBody: () => ({ paused: true }) },
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      '@/app/lib/checkout-tiers': { TIERS: {} }, '@/app/lib/format-price': { formatCents: () => '' },
      '@/app/lib/site-url': { SITE_URL: BASE }, '@/app/lib/api-error': { publicError: () => ({}) },
      '@/app/lib/customer-session': { CUSTOMER_COOKIE_NAME: 'gatetest_customer' },
      '@/app/lib/verified-account': { accountFromToken: (t) => (t === 'signed' ? { state: 'verified', email: 'a@b.c', login: 'SessionOrg', accessToken: null } : { state: 'signed_out' }) },
    });
    return POST({ json: async () => body, headers: new Map(), cookies: { get: () => (cookie ? { value: cookie } : undefined) } });
  };

  it('a signed-in cart makes one Stripe session; the account is the session login, not the body', async () => {
    const res = await post({ skus: ['agency-wp', 'appsec-cloud', 'quick'], account: 'attacker' }, 'signed');
    assert.equal(res.status, 200);
    assert.equal(res.body.checkoutUrl, 'https://checkout.stripe.example/c');
    assert.equal(stripeBodies.length, 1);
    const p = new URLSearchParams(stripeBodies[0]);
    assert.equal(p.get('mode'), 'subscription');
    assert.equal(p.get('metadata[account]'), 'sessionorg');
  });

  it('every refusal makes zero Stripe calls', async () => {
    const cases = [[{ skus: [] }, 'signed', 400], [{ skus: ['quick', 'quick'] }, 'signed', 400], [{ skus: ['ma-bundle'] }, 'signed', 400],
      [{ skus: ['continuous'] }, 'signed', 400], [{ skus: ['quick'] }, '', 401]];
    for (const [body, cookie, status] of cases) {
      const res = await post(body, cookie);
      assert.equal(res.status, status, JSON.stringify(body));
    }
    assert.equal((await post({ skus: ['quick'] }, 'signed', true)).status, 503);
    assert.equal(stripeBodies.length, 0);
  });
});

describe('addPackToSubscription (mocked Stripe, real PostgreSQL)', () => {
  let pg;
  const SCHEMA_DIR = path.join(__dirname, '..', 'website', 'migrations', 'schema');
  const calls = [];
  const agency = open.ALL_SKUS.find((x) => x.id === 'appsec-cloud');
  const stripe = async (method, p, body) => {
    calls.push([method, p, body]);
    if (method === 'GET') return { data: [{ id: 'price_test_1', unit_amount: agency.priceCents, recurring: { interval: 'month' } }] };
    return { id: 'si_test_1' };
  };
  before(async () => {
    pg = startLocalPg();
    if (!pg.available) return;
    const adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
    assert.equal((await runMigrations(adapter, SCHEMA_DIR)).status, 'applied');
    gate.useAdapterForTests(adapter);
  });
  after(() => { gate.useAdapterForTests(null); if (pg && pg.available) pg.stop(); });
  beforeEach(() => { calls.length = 0; });
  const skip = (t) => { if (pg && pg.available) return false; t.skip(`NOT CHECKED: ${pg && pg.reason}`); return true; };
  const add = (account, extra = {}) => addPackToSubscription({ sku: 'appsec-cloud', account, sql: pg.sql, stripeRequest: stripe, catalog: open, env: {}, log: { error() {} }, ...extra });

  it('adds an item to the account\'s own subscription with create_prorations and grants the packs, idempotently', async (t) => {
    if (skip(t)) return;
    await store.grantEntitlement(pg.sql, { accountScope: 'addon-co', packId: 'wordpress-agency', sourceSku: 'agency-wp', stripeSessionId: 'cs_a1', stripeSubscriptionId: 'sub_addon_co' });
    const r = await add('addon-co');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    const post = calls.find((c) => c[0] === 'POST');
    const p = new URLSearchParams(post[2]);
    assert.equal(post[1], '/v1/subscription_items');
    assert.equal(p.get('subscription'), 'sub_addon_co');
    assert.equal(p.get('price'), 'price_test_1');
    assert.equal(p.get('proration_behavior'), 'create_prorations');
    const packs = await store.listActivePacks(pg.sql, 'addon-co');
    for (const id of r.body.granted) assert.ok(packs.includes(id), id);
    const again = await add('addon-co');
    assert.equal(again.status, 409, 'a second add is refused and Stripe is not called twice');
    assert.equal(calls.filter((c) => c[0] === 'POST').length, 1);
  });

  it('refuses another account\'s subscription id (403) and an account with no subscription (404): no POST to Stripe', async (t) => {
    if (skip(t)) return;
    await store.grantEntitlement(pg.sql, { accountScope: 'owner-a', packId: 'wordpress-agency', sourceSku: 'agency-wp', stripeSessionId: 'cs_o1', stripeSubscriptionId: 'sub_owner_a' });
    await store.grantEntitlement(pg.sql, { accountScope: 'owner-b', packId: 'wordpress-agency', sourceSku: 'agency-wp', stripeSessionId: 'cs_o2', stripeSubscriptionId: 'sub_owner_b' });
    assert.equal((await add('owner-b', { subscriptionId: 'sub_owner_a' })).status, 403);
    assert.equal((await add('nobody')).status, 404);
    assert.equal((await add('')).status, 401);
    assert.equal((await add('owner-b', { sku: 'quick' })).status, 400);
    assert.equal(calls.length, 0);
  });

  it('a Stripe price that disagrees with the catalog adds nothing (fail closed)', async (t) => {
    if (skip(t)) return;
    await store.grantEntitlement(pg.sql, { accountScope: 'drift-co', packId: 'wordpress-agency', sourceSku: 'agency-wp', stripeSessionId: 'cs_d1', stripeSubscriptionId: 'sub_drift' });
    const drift = async (m, p, b) => { calls.push([m, p, b]); return { data: [{ id: 'p', unit_amount: 1, recurring: { interval: 'month' } }] }; };
    const r = await add('drift-co', { stripeRequest: drift });
    assert.equal(r.status, 502);
    assert.equal(calls.filter((c) => c[0] === 'POST').length, 0);
  });
});

const SECRET = 'whsec_cart_fixture';
describe('stripe webhook: multi-SKU cart session (real route, real PostgreSQL)', () => {
  let pg; let webhook;
  const SCHEMA_DIR = path.join(__dirname, '..', 'website', 'migrations', 'schema');
  before(async () => {
    pg = startLocalPg();
    if (!pg.available) return;
    const adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
    assert.equal((await runMigrations(adapter, SCHEMA_DIR)).status, 'applied');
    gate.useAdapterForTests(adapter);
    process.env.STRIPE_WEBHOOK_SECRET = SECRET;
    webhook = loadTsRoute('app/api/stripe-webhook/route.ts', {
      'next/server': { NextResponse, after: () => {} },
      '../../lib/scan-executor': { runScanJob: async () => {} },
      '../../lib/server-spend-guard': { withPaidRun: async (_p, fn) => fn() },
      '../../lib/db': { getDb: () => pg.sql }, '@/app/lib/db': { getDb: () => pg.sql },
    });
  });
  after(() => { gate.useAdapterForTests(null); delete process.env.STRIPE_WEBHOOK_SECRET; if (pg && pg.available) pg.stop(); });
  const skip = (t) => { if (pg && pg.available) return false; t.skip(`NOT CHECKED: ${pg && pg.reason}`); return true; };
  let seq = 0;
  const send = (object) => {
    const event = { id: `evt_cart_${process.pid}_${++seq}`, type: 'checkout.session.completed', created: Math.floor(Date.now() / 1000), data: { object } };
    const t = Math.floor(Date.now() / 1000);
    const sig = crypto.createHmac('sha256', SECRET).update(`${t}.${JSON.stringify(event)}`).digest('hex');
    return webhook.POST({ text: async () => JSON.stringify(event), headers: new Headers({ 'stripe-signature': `t=${t},v1=${sig}` }) });
  };
  const granted = async (a) => (await pg.sql`SELECT pack_id FROM account_entitlements WHERE account_scope = ${a} AND status = 'active' ORDER BY pack_id`).map((r) => r.pack_id);
  const meta = (account) => ({ product: 'pack', skus: 'agency-wp,tech-dd-license,quick', account });

  it('a paid cart grants every pack it names (suite and one-time pack, audit ignored); the unpaid one grants none', async (t) => {
    if (skip(t)) return;
    const unpaid = await send({ id: 'cs_cart_unpaid', mode: 'subscription', subscription: 'sub_c_u', payment_status: 'unpaid', metadata: meta('cart-unpaid') });
    assert.equal(unpaid.body.note, 'awaiting_payment');
    assert.deepEqual(await granted('cart-unpaid'), []);
    const paid = await send({ id: 'cs_cart_paid', mode: 'subscription', subscription: 'sub_c_p', payment_status: 'paid', metadata: meta('cart-paid') });
    assert.equal(paid.body.product, 'pack');
    assert.deepEqual(await granted('cart-paid'), ['ai-app-rescue', 'tech-dd-license', 'wordpress-agency', 'wordpress-plugin-cert']);
  });
});

describe('account catalog view and markup', () => {
  it('groups every SKU by category with catalog prices and real sale states; owned packs are marked', () => {
    const groups = buildCatalogView({ catalog: real, activePacks: ['tech-dd-license'] });
    assert.deepEqual(groups.map((g) => g.id), ['audits', 'packs', 'addons', 'plans']);
    const item = (id) => groups.flatMap((g) => g.items).find((i) => i.id === id);
    assert.equal(item('quick').state, 'cart');
    assert.equal(item('quick').priceLine, real.priceLine(real.sku('quick')));
    assert.equal(item('ma-bundle').state, 'contact');
    assert.equal(item('agency-wp').state, 'waitlist');
    assert.equal(item('continuous').state, 'elsewhere');
    assert.equal(item('tech-dd-license').owned, true);
    assert.equal(item('mergers-dataroom').owned, false);
  });

  it('renders categories, the contact and waitlist states, and disables add when sales are paused', () => {
    const { loadComponent, render, React } = require('./helpers/render-tsx');
    const { AccountCatalog } = loadComponent('app/components/AccountCatalog.tsx');
    const groups = buildCatalogView({ catalog: real, activePacks: [] });
    const html = render(React.createElement(AccountCatalog, { groups, salesPaused: false, hasSubscription: false, supportEmail: 'support@gatetest.example' }));
    for (const title of ['One-time audits', 'Packs and suites', 'Add-on subscriptions', 'Organisation plans', 'Cart']) assert.ok(html.includes(title), title);
    assert.match(html, /Contact sales/);
    assert.match(html, /mailto:support@gatetest\.example/);
    assert.match(html, /Waitlist/);
    assert.match(html, /Nothing in the cart yet/);
    const paused = render(React.createElement(AccountCatalog, { groups, salesPaused: true, hasSubscription: false, supportEmail: 'support@gatetest.example' }));
    assert.match(paused, /Purchases are paused/);
    assert.match(paused, /disabled=""[^>]*>Add to cart/);
  });
});
