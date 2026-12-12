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
    assert.equal(build(['quick', 'quick']).code, 'cart_duplicate');
    assert.equal(build(['nope']).status, 400);
    assert.equal(build(['continuous']).status, 400, 'an add-on subscription is not a cart line');
    const closed = build(['ma-bundle'], 'acme', real);
    assert.equal(closed.status, 400);
    assert.equal(closed.code, 'cart_not_self_serve');
    const yearly = { ...open, ALL_SKUS: open.ALL_SKUS.map((x) => (x.id === 'appsec-cloud' ? { ...x, interval: 'year' } : x)) };
    const mixed = build(['agency-wp', 'appsec-cloud'], 'acme', yearly);
    assert.equal(mixed.status, 400);
    assert.equal(mixed.code, 'cart_mixed_intervals');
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
      '@/app/lib/product-catalog': open,
      '@/app/lib/consent-receipt': { withConsentParams: (p, extra) => { for (const [k, v] of Object.entries(extra)) p.set(k, v); return p; }, consentRefusalBody: () => null,
        createCheckoutSessionWithConsent: async (_sql, a) => a.createSession({ 'metadata[consent_receipt_id]': 'cr_ok' }) },
      '@/app/lib/password-auth-http': { csrfOk: () => true },
      'next/server': { NextResponse }, https: fakeHttps,
      '@/app/lib/adoption-track': { trackFunnel: async () => {} },
      '@/app/lib/sales-pause': { salesPaused: () => paused, salesPausedBody: () => ({ paused: true }) },
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      '@/app/lib/db': { getDb: () => async () => [] },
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
    assert.equal(again.body.code, 'pack_already_owned');
    assert.equal(calls.filter((c) => c[0] === 'POST').length, 1);
  });

  it('refuses another account\'s subscription id (403) and an account with no subscription (404): no POST to Stripe', async (t) => {
    if (skip(t)) return;
    await store.grantEntitlement(pg.sql, { accountScope: 'owner-a', packId: 'wordpress-agency', sourceSku: 'agency-wp', stripeSessionId: 'cs_o1', stripeSubscriptionId: 'sub_owner_a' });
    await store.grantEntitlement(pg.sql, { accountScope: 'owner-b', packId: 'wordpress-agency', sourceSku: 'agency-wp', stripeSessionId: 'cs_o2', stripeSubscriptionId: 'sub_owner_b' });
    assert.equal((await add('owner-b', { subscriptionId: 'sub_owner_a' })).body.code, 'addon_foreign_subscription');
    assert.equal((await add('nobody')).body.code, 'addon_no_subscription');
    assert.equal((await add('')).status, 401);
    assert.equal((await add('owner-b', { sku: 'quick' })).status, 400);
    assert.equal(calls.length, 0);
  });

  // A stateful Stripe: subscription items persist, and a POST with a seen Idempotency-Key replays the first answer.
  function statefulStripe() {
    const st = { items: [], posts: [], keys: new Map() };
    st.request = async (method, p, body, opts = {}) => {
      if (p.startsWith('/v1/prices')) return { data: [{ id: 'price_test_1', unit_amount: agency.priceCents, recurring: { interval: 'month' } }] };
      if (method === 'GET') return { data: st.items.slice() };
      st.posts.push({ body, key: opts.idempotencyKey });
      await new Promise((r) => setImmediate(r));
      if (opts.idempotencyKey && st.keys.has(opts.idempotencyKey)) return st.keys.get(opts.idempotencyKey);
      const item = { id: `si_${st.items.length + 1}`, price: { id: 'price_test_1' } };
      st.items.push(item);
      if (opts.idempotencyKey) st.keys.set(opts.idempotencyKey, item);
      return item;
    };
    return st;
  }
  const grantsFor = async (a) => (await pg.sql`SELECT COUNT(*)::int AS n FROM account_entitlements WHERE account_scope = ${a} AND source_sku = 'appsec-cloud'`)[0].n;

  it('two concurrent add-on requests bill once: every POST carries the same Idempotency-Key and the grants are not doubled', async (t) => {
    if (skip(t)) return;
    await store.grantEntitlement(pg.sql, { accountScope: 'race-co', packId: 'wordpress-agency', sourceSku: 'agency-wp', stripeSessionId: 'cs_rc', stripeSubscriptionId: 'sub_race' });
    const st = statefulStripe();
    const rs = await Promise.all([add('race-co', { stripeRequest: st.request }), add('race-co', { stripeRequest: st.request })]);
    assert.ok(rs.every((r) => r.status === 200 || r.status === 409), JSON.stringify(rs.map((r) => r.status)));
    assert.equal(st.items.length, 1, 'one billed subscription item');
    assert.equal(new Set(st.posts.map((x) => x.key)).size, 1);
    assert.ok(st.posts[0].key);
    const once = await grantsFor('race-co');
    assert.ok(once > 0);
    assert.equal(await grantsFor('race-co'), once);
  });

  it('a retry after a failed grant finds the existing item and makes no second POST', async (t) => {
    if (skip(t)) return;
    await store.grantEntitlement(pg.sql, { accountScope: 'retry-co', packId: 'wordpress-agency', sourceSku: 'agency-wp', stripeSessionId: 'cs_rt', stripeSubscriptionId: 'sub_retry' });
    const st = statefulStripe();
    const failing = new Proxy(pg.sql, { apply: (target, thisArg, args) => (String(args[0] && args[0][0]).includes('INSERT INTO account_entitlements') ? Promise.reject(new Error('db down')) : Reflect.apply(target, thisArg, args)) });
    const first = await add('retry-co', { stripeRequest: st.request, sql: failing });
    assert.equal(first.status, 500);
    assert.equal(st.posts.length, 1);
    const second = await add('retry-co', { stripeRequest: st.request });
    assert.equal(second.status, 200, JSON.stringify(second.body));
    assert.equal(st.posts.length, 1, 'the existing item was reused, nothing re-created');
    assert.ok(await grantsFor('retry-co') > 0);
  });

  it('a SKU with no lookup key makes zero Stripe calls', async (t) => {
    if (skip(t)) return;
    await store.grantEntitlement(pg.sql, { accountScope: 'nokey-co', packId: 'wordpress-agency', sourceSku: 'agency-wp', stripeSessionId: 'cs_nk', stripeSubscriptionId: 'sub_nokey' });
    const nokey = { ...open, ALL_SKUS: open.ALL_SKUS.map((x) => (x.id === 'appsec-cloud' ? { ...x, stripeLookupKey: undefined } : x)) };
    const r = await add('nokey-co', { catalog: nokey });
    assert.equal(r.status, 502);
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

  const credits = async (a) => (await pg.sql`SELECT sku FROM account_audit_credits WHERE account_scope = ${a} AND spent_at IS NULL ORDER BY sku`).map((r) => r.sku);
  it('a paid cart gives one audit credit per audit SKU, once even when Stripe redelivers; unpaid gives none', async (t) => {
    if (skip(t)) return;
    await send({ id: 'cs_cr_unpaid', mode: 'subscription', subscription: 'sub_cr_u', payment_status: 'unpaid', metadata: { product: 'pack', skus: 'quick,full', account: 'credit-unpaid' } });
    assert.deepEqual(await credits('credit-unpaid'), []);
    const m = { product: 'pack', skus: 'quick,full', account: 'credit-paid' };
    const first = await send({ id: 'cs_cr_paid', mode: 'payment', payment_status: 'paid', metadata: m });
    assert.deepEqual(first.body.credited, ['quick', 'full']);
    const live = await send({ id: 'cs_cr_live', mode: 'payment', payment_status: 'paid', metadata: { product: 'pack', skus: 'web_scan,wp_health', account: 'credit-live' } });
    assert.equal(live.body.note, 'unknown_pack_sku', 'a live-site audit is never credited');
    await send({ id: 'cs_cr_paid', mode: 'payment', payment_status: 'paid', metadata: m });
    assert.deepEqual(await credits('credit-paid'), ['full', 'quick']);
    assert.deepEqual(await granted('credit-paid'), [], 'an audit-only cart grants no pack');
  });
});

describe('redeemAuditCredit (real PostgreSQL)', () => {
  const { redeemAuditCredit } = require('../website/app/lib/account-audit-redeem');
  const credits = require('../website/app/lib/account-audit-credits-store');
  let pg;
  const SCHEMA_DIR = path.join(__dirname, '..', 'website', 'migrations', 'schema');
  const queued = [];
  const enqueue = async (o) => { queued.push(o); return { duplicate: false, id: queued.length }; };
  before(async () => {
    pg = startLocalPg();
    if (!pg.available) return;
    const adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
    assert.equal((await runMigrations(adapter, SCHEMA_DIR)).status, 'applied');
    gate.useAdapterForTests(adapter);
  });
  after(() => { gate.useAdapterForTests(null); if (pg && pg.available) pg.stop(); });
  beforeEach(() => { queued.length = 0; });
  const skip = (t) => { if (pg && pg.available) return false; t.skip(`NOT CHECKED: ${pg && pg.reason}`); return true; };
  const redeem = (account, extra = {}) => redeemAuditCredit({ sku: 'quick', target: 'https://github.com/acme/app', account, sql: pg.sql, enqueue, log: { error() {} }, ...extra });
  const unspent = async (a) => (await credits.listCredits(pg.sql, a)).find((c) => c.sku === 'quick');

  it('spends exactly one credit and queues one scan at the audit\'s tier; a second redeem with no credit left is refused', async (t) => {
    if (skip(t)) return;
    await credits.grantCredit(pg.sql, { accountScope: 'spender', sku: 'quick', stripeSessionId: 'cs_s1' });
    await credits.grantCredit(pg.sql, { accountScope: 'spender', sku: 'quick', stripeSessionId: 'cs_s2' });
    const r = await redeem('spender');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(queued.length, 1);
    assert.equal(queued[0].metadata.tier, 'quick');
    assert.equal(queued[0].metadata.url, 'https://github.com/acme/app');
    assert.equal((await unspent('spender')).count, 1);
    assert.equal((await redeem('spender')).status, 200);
    const none = await redeem('spender');
    assert.equal(none.status, 409);
    assert.equal(none.body.code, 'audit_no_credit');
    assert.equal(queued.length, 2, 'the refused redeem queued nothing');
  });

  it('another account\'s credit cannot be spent', async (t) => {
    if (skip(t)) return;
    await credits.grantCredit(pg.sql, { accountScope: 'victim', sku: 'quick', stripeSessionId: 'cs_v1' });
    assert.equal((await redeem('thief')).status, 409);
    assert.equal(queued.length, 0);
    assert.equal((await unspent('victim')).count, 1);
  });

  it('five concurrent redeems against two credits spend exactly two', async (t) => {
    if (skip(t)) return;
    for (const id of ['cs_c1', 'cs_c2']) await credits.grantCredit(pg.sql, { accountScope: 'racer', sku: 'quick', stripeSessionId: id });
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => redeem('racer')));
    assert.equal(results.filter((r) => r.status === 200).length, 2);
    assert.equal(results.filter((r) => r.status === 409).length, 3);
    assert.equal(queued.length, 2);
    assert.equal(await unspent('racer'), undefined);
  });

  it('a failed enqueue gives the credit back; a bad target and a live-site audit spend nothing', async (t) => {
    if (skip(t)) return;
    await credits.grantCredit(pg.sql, { accountScope: 'refunder', sku: 'quick', stripeSessionId: 'cs_r1' });
    await credits.grantCredit(pg.sql, { accountScope: 'refunder', sku: 'web_scan', stripeSessionId: 'cs_r2' });
    const boom = await redeem('refunder', { enqueue: async () => { throw new Error('queue down'); } });
    assert.equal(boom.status, 502);
    assert.equal((await unspent('refunder')).count, 1);
    assert.equal((await redeem('refunder', { target: 'not a url' })).status, 400);
    const live = await redeem('refunder', { sku: 'web_scan', target: 'https://example.com' });
    assert.equal(live.status, 400);
    assert.equal(live.body.code, 'cart_sold_separately');
    assert.equal((await unspent('refunder')).count, 1);
    assert.equal((await redeem('')).status, 401);
    assert.equal((await redeem('refunder')).status, 200, 'control: the same credit spends once the queue works');
  });
});

describe('scan worker runs a credit row at its own tier (real runWorkerTick)', () => {
  const { runWorkerTick } = require('../website/app/lib/scan-worker.js');
  const SQLX = Object.assign(async () => [], { query: async () => [] });
  async function tickWith(metadata) {
    const runs = [];
    const qs = { reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
      claimNextJob: async () => ({ id: 9, event_id: 'e9', repository: 'a/b', sha: 'a'.repeat(40), ref: null, pull_request_number: null, attempts: 1, host: 'api', triggered_by: 'account:x', metadata }),
      markDone: async () => ({ updated: true, stale: false }), markFailed: async () => ({ updated: true, stale: false }), markNotChecked: async () => ({ updated: true, stale: false }) };
    await runWorkerTick({ sql: SQLX, queueStore: qs, sendCallback: async () => {},
      usageStore: { resolveAccountKey: () => 'k', aiTotalsFromModules: () => ({ aiCalls: 0, tokensIn: 0, tokensOut: 0, usd: 0 }), countBlockingFindings: () => 0, recordUsage: async () => ({ id: 1 }) },
      runScan: async (...a) => { runs.push(a); return { status: 'complete', modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 1 }; } });
    return runs;
  }
  const url = 'https://github.com/a/b';
  it('a credit row with tier=full runs the full tier; an ordinary api row runs the worker default', async () => {
    const credit = await tickWith({ url, tier: 'full', suite: 'full', source: 'audit_credit' });
    assert.equal(credit[0][1], 'full');
    const ordinary = await tickWith({ url, tier: 'full', suite: 'full' });
    assert.notEqual(ordinary[0][1], 'full', 'a row not marked as a credit never picks its own tier');
    const def = await tickWith({ url });
    assert.equal(ordinary[0][1], def[0][1]);
  });
  it('an unknown or non-repo tier on a credit row falls back to the worker tier', async () => {
    const def = (await tickWith({ url }))[0][1];
    for (const tier of ['web_scan', 'enterprise', '', null, 7]) assert.equal((await tickWith({ url, tier, source: 'audit_credit' }))[0][1], def, String(tier));
  });
});

describe('live-site audits are not sold in a cart (no delivery path from a cart session)', () => {
  it('web_scan and wp_health are refused with a 400 saying sold separately; a repo audit is accepted (control)', () => {
    for (const id of ['web_scan', 'wp_health']) {
      const r = build([id]);
      assert.equal(r.status, 400, id);
      assert.equal(r.code, 'cart_sold_separately');
    }
    assert.equal(build(['quick']).ok, true);
  });
});

describe('refusal codes render their authored sentence, never server text', () => {
  const { customerHostedFailure, API_ERROR_COPY } = require('../website/app/lib/api-error');
  it('every C.8 refusal code is registered, and a known code renders its specific sentence', () => {
    for (const code of ['sign_in_required', 'cart_empty', 'cart_duplicate', 'cart_sold_separately', 'cart_not_self_serve', 'cart_mixed_intervals', 'addon_no_subscription', 'addon_foreign_subscription', 'pack_already_owned', 'pack_unavailable', 'addon_failed', 'audit_target_invalid', 'audit_no_credit', 'audit_queue_busy', 'audit_queue_failed']) {
      assert.ok(API_ERROR_COPY[code] && API_ERROR_COPY[code].length > 20, code);
    }
    assert.equal(customerHostedFailure(409, { code: 'audit_no_credit', error: 'server text' }), API_ERROR_COPY.audit_no_credit);
    assert.doesNotMatch(customerHostedFailure(409, { code: 'audit_no_credit', error: 'server text' }), /server text/);
  });
  it('control: an unknown code gets the generic status sentence and never the server error text', () => {
    const generic = customerHostedFailure(409, { code: 'made_up', error: 'SECRET server text' });
    assert.match(generic, /HTTP 409/);
    assert.doesNotMatch(generic, /SECRET/);
  });
  it('a refusal body carries its code and the registry sentence', () => {
    const r = build(['quick', 'quick']);
    assert.deepEqual([r.code, r.error], ['cart_duplicate', API_ERROR_COPY.cart_duplicate]);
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
    const withCredit = render(React.createElement(AccountCatalog, { groups, salesPaused: false, hasSubscription: false, supportEmail: 'support@gatetest.example', credits: [{ sku: 'quick', name: 'Quick Scan', count: 2 }] }));
    assert.match(withCredit, /Audit credits/);
    assert.match(withCredit, /2 unspent/);
    assert.match(withCredit, /Run this audit/);
    assert.doesNotMatch(html, /Run this audit/);
  });
});

describe('refundLogged (KI 266: a failed refund is never silent)', () => {
  const { refundLogged } = require('../website/app/lib/account-audit-redeem');
  const run = async (refund) => {
    const logged = [];
    const ok = await refundLogged({ refundCredit: refund }, null, 'acme', 7, { error: (m, d) => logged.push([m, d]) });
    return { ok, logged };
  };
  it('a false refund (no spent row matched) is logged with the credit id', async () => {
    const r = await run(async () => false);
    assert.equal(r.ok, false);
    assert.deepEqual(r.logged, [['[audit-redeem] refund failed', { creditId: 7 }]]);
  });
  it('a thrown refund is logged too', async () => {
    const r = await run(async () => { throw new Error('db down'); });
    assert.equal(r.ok, false);
    assert.equal(r.logged.length, 1);
  });
  it('control: a successful refund logs nothing', async () => {
    const r = await run(async () => true);
    assert.equal(r.ok, true);
    assert.equal(r.logged.length, 0);
  });
});
