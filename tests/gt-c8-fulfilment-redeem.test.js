'use strict';

// =============================================================================
// GT-C.8 (part 2): cart fulfilment through the real webhook (mixed cart, delayed payment, audit credits),
// audit-credit redemption (real PostgreSQL) and the redeem route under a sales pause. Test-mode values only.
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

const NextResponse = { json: (body, init = {}) => ({ body, status: init.status ?? 200, json: async () => body }) };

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
  const send = (object, type = 'checkout.session.completed') => {
    const event = { id: `evt_cart_${process.pid}_${++seq}`, type, created: Math.floor(Date.now() / 1000), data: { object } };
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

  it('a one-time pack bought with a monthly one survives cancelling the subscription; the monthly pack is revoked (control)', async (t) => {
    if (skip(t)) return;
    const mixed = await send({ id: 'cs_mix', mode: 'subscription', subscription: 'sub_mix', payment_status: 'paid', metadata: { product: 'pack', skus: 'agency-wp,tech-dd-license', account: 'mix-co' } });
    assert.equal(mixed.status, 200);
    const rows = await pg.sql`SELECT pack_id, stripe_subscription_id FROM account_entitlements WHERE account_scope = 'mix-co'`;
    assert.equal(rows.find((r) => r.pack_id === 'tech-dd-license').stripe_subscription_id, null);
    assert.equal(rows.find((r) => r.pack_id === 'wordpress-agency').stripe_subscription_id, 'sub_mix');
    assert.equal((await send({ id: 'sub_mix', status: 'canceled' }, 'customer.subscription.deleted')).status, 200);
    assert.deepEqual(await granted('mix-co'), ['tech-dd-license']);
  });

  it('a delayed payment grants only when it settles: completed-unpaid and async_payment_failed grant none, async_payment_succeeded grants', async (t) => {
    if (skip(t)) return;
    const base = { id: 'cs_async', mode: 'subscription', subscription: 'sub_async', metadata: { product: 'pack', skus: 'agency-wp,quick', account: 'async-co' } };
    assert.equal((await send({ ...base, payment_status: 'unpaid' })).body.note, 'awaiting_payment');
    assert.equal((await send({ ...base, payment_status: 'unpaid' }, 'checkout.session.async_payment_failed')).status, 200);
    assert.deepEqual(await granted('async-co'), []);
    assert.deepEqual(await credits('async-co'), []);
    const ok = await send({ ...base, payment_status: 'paid' }, 'checkout.session.async_payment_succeeded');
    assert.equal(ok.body.product, 'pack');
    assert.ok((await granted('async-co')).includes('wordpress-agency'));
    assert.deepEqual(await credits('async-co'), ['quick']);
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

  it('a duplicate or empty enqueue answer queues nothing: the credit is given back and the answer is not queued:true', async (t) => {
    if (skip(t)) return;
    await credits.grantCredit(pg.sql, { accountScope: 'dupe-co', sku: 'quick', stripeSessionId: 'cs_d1' });
    for (const answer of [{ duplicate: true, id: null }, undefined, null, { notChecked: true, id: null }]) {
      const r = await redeem('dupe-co', { enqueue: async () => answer });
      assert.equal(r.status, 502, JSON.stringify(answer)); assert.equal(r.body.code, 'audit_queue_failed'); assert.equal(r.body.queued, undefined);
      assert.equal((await unspent('dupe-co')).count, 1, 'the credit is kept');
    }
    assert.equal((await redeem('dupe-co')).status, 200, 'control: a real enqueue still spends it');
  });

  it('when the credit cannot be restored the answer says so and never claims it is kept', async (t) => {
    if (skip(t)) return;
    await credits.grantCredit(pg.sql, { accountScope: 'norefund-co', sku: 'quick', stripeSessionId: 'cs_nr' });
    const failing = new Proxy(pg.sql, { apply: (target, thisArg, args) => (String(args[0] && args[0][0]).includes('SET spent_at = NULL') ? Promise.resolve([]) : Reflect.apply(target, thisArg, args)) });
    const logged = [];
    const r = await redeem('norefund-co', { sql: failing, enqueue: async () => ({ duplicate: true }), log: { error: (...a) => logged.push(a) } });
    assert.equal(r.status, 500); assert.equal(r.body.code, 'audit_credit_refund_failed');
    assert.ok(logged.some((l) => l[0] === '[audit-redeem] refund failed'));
    const quota = await redeem('norefund-co', { sql: failing, enqueue: async () => ({ quota: { allowed: false } }), log: { error() {} } });
    assert.equal(quota.body.code === 'audit_queue_busy', false, 'a failed refund is never answered with "your credit is kept"');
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

describe('POST /api/account/audits/redeem under a sales pause', () => {
  it('is not blocked by the sales pause (purchased credits stay usable); the purchase routes still are (control)', () => {
    const redeemSrc = require('node:fs').readFileSync(path.join(__dirname, '..', 'website', 'app', 'api', 'account', 'audits', 'redeem', 'route.ts'), 'utf8');
    assert.doesNotMatch(redeemSrc, /salesPaused\s*\(/);
    for (const route of ['app/api/account/packs/add-on/route.ts', 'app/api/checkout/route.ts']) {
      assert.match(require('node:fs').readFileSync(path.join(__dirname, '..', 'website', route), 'utf8'), /salesPaused\s*\(\)/, route);
    }
  });
});
