'use strict';

// =============================================================================
// GT-C.6: 15 self-serve checkout SKUs (6 audits + 3 add-ons + 3 org plans +
// 3 pack suites), 5 contact-only SKUs, sales-pause fail-closed, clickwrap
// consent, and real PostgreSQL 16 webhook fulfilment + revocation control pairs.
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
const catalog = require('../website/app/lib/product-catalog.ts');
const { TIERS } = require('../website/app/lib/checkout-tiers.ts');
const core = require('../src/core/account-entitlements');
const store = require('../website/app/lib/account-entitlements-store');
const noSlopCheckout = require('../website/app/lib/no-slop-gate-checkout');
const { NO_SLOP_TIER } = require('../website/app/lib/consent-receipt');

const NextResponse = { json: (body, init = {}) => ({ body, status: init.status ?? 200, json: async () => body }) };
const BASE = 'https://gatetest.example';
const SCHEMA_DIR = path.join(__dirname, '..', 'website', 'migrations', 'schema');
const WEBHOOK_SECRET = 'whsec_gt_c6_15_skus_fixture';

const SELF_SERVE_IDS = [
  'web_scan', 'wp_health', 'quick', 'full', 'scan_fix', 'nuclear',
  'continuous', 'mcp', 'no-slop-gate',
  'starter', 'growth', 'scale',
  'agency-wp', 'appsec-cloud', 'sovereign-compliance',
];
const CONTACT_IDS = ['enterprise', 'sovereign-appliance', 'tech-dd-license', 'mergers-dataroom', 'ma-bundle'];
const NEW_ORG_PLANS = [
  ['starter', 'starter', 14900, 10],
  ['growth', 'growth', 39900, 30],
  ['scale', 'scale', 89900, 60],
];
const NEW_PACK_SUITES = [
  ['agency-wp', 'agency_wp', 9900, ['ai-app-rescue', 'wordpress-agency', 'wordpress-plugin-cert']],
  ['appsec-cloud', 'appsec_cloud', 19900, ['cloud-iac-supply-chain', 'enterprise-supply-chain-posture', 'polyglot-appsec']],
  ['sovereign-compliance', 'sovereign_compliance', 29900, ['compliance-posture', 'sovereign-ai-risk-dossier', 'sovereign-oci-agent-zero-trust', 'sovereign-release-attestation']],
];

describe('catalog and checkout-tiers cover all 15 self-serve SKUs and refuse 5 contact SKUs', () => {
  it('exact counts: 15 checkout SKUs, 5 contact SKUs, 0 waitlist SKUs', () => {
    const checkout = catalog.ALL_SKUS.filter((s) => s.sale === 'checkout');
    const contact = catalog.ALL_SKUS.filter((s) => s.sale === 'contact');
    const waitlist = catalog.ALL_SKUS.filter((s) => s.sale === 'waitlist');
    assert.deepEqual(checkout.map((s) => s.id).sort(), [...SELF_SERVE_IDS].sort());
    assert.deepEqual(contact.map((s) => s.id).sort(), [...CONTACT_IDS].sort());
    assert.equal(waitlist.length, 0);
  });

  it('every self-serve SKU has a valid Stripe lookup key and integer cents; 14 TIERS match catalog 1:1', () => {
    for (const id of SELF_SERVE_IDS) {
      const s = catalog.sku(id);
      assert.equal(s.sale, 'checkout', id);
      assert.match(s.stripeLookupKey || '', /^gatetest_[a-z0-9_]+$/, id);
      assert.ok(Number.isInteger(s.priceCents) && s.priceCents > 0, id);
      if (id !== 'no-slop-gate') {
        assert.ok(s.checkoutTier && TIERS[s.checkoutTier], `${id} missing TIERS entry`);
        assert.equal(TIERS[s.checkoutTier].priceInCents, s.priceCents, id);
        assert.equal(TIERS[s.checkoutTier].name, s.name, id);
        assert.equal(Boolean(TIERS[s.checkoutTier].recurring), Boolean(s.interval), id);
      }
    }
    for (const [id, tierKey, cents, cap] of NEW_ORG_PLANS) {
      assert.equal(TIERS[tierKey].priceInCents, cents, id);
      assert.equal(TIERS[tierKey].target, 'account', id);
      assert.equal(TIERS[tierKey].committerCap, cap, id);
      assert.equal(TIERS[tierKey].recurring, true, id);
    }
    for (const [id, tierKey, cents] of NEW_PACK_SUITES) {
      assert.equal(TIERS[tierKey].priceInCents, cents, id);
      assert.equal(TIERS[tierKey].target, 'account', id);
      assert.equal(TIERS[tierKey].skuId, id, id);
      assert.equal(TIERS[tierKey].recurring, true, id);
    }
    for (const id of CONTACT_IDS) {
      assert.equal(catalog.sku(id).sale, 'contact', id);
      assert.equal(catalog.sku(id).checkoutTier, undefined, id);
      assert.equal(TIERS[id], undefined, id);
    }
  });
});

describe('POST /api/checkout/consent + POST /api/checkout across all 15 checkout SKUs and 5 contact SKUs', () => {
  let savedKey;
  const stripeBodies = [];
  const fakeHttps = {
    request: (_opts, cb) => {
      const req = {
        on: () => req, setTimeout: () => req, destroy: () => {},
        write: (b) => stripeBodies.push(b),
        end: () => {
          const res = {
            on: (e, f) => {
              if (e === 'data') f(Buffer.from(JSON.stringify({ id: 'cs_test_15', url: 'https://checkout.stripe.example/15' })));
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

  before(() => { savedKey = process.env.STRIPE_SECRET_KEY; process.env.STRIPE_SECRET_KEY = 'sk_test_' + 'a'.repeat(24); });
  after(() => { if (savedKey === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = savedKey; });
  beforeEach(() => { stripeBodies.length = 0; });

  function harness({ paused = false, csrf = true, signedIn = true } = {}) {
    const receipts = new Map();
    let seq = 0;
    const realConsent = require('../website/app/lib/consent-receipt');
    const consentStub = {
      NO_SLOP_TIER,
      validateConsentInput: () => ({ ok: true, errors: [] }),
      tenantIdForCheckout: realConsent.tenantIdForCheckout,
      withConsentParams: realConsent.withConsentParams,
      consentRefusalBody: realConsent.consentRefusalBody,
      recordConsentReceipt: async (_sql, a) => {
        const receiptId = `cr_test_${++seq}`;
        receipts.set(receiptId, { tenantId: a.tenantId, tier: a.tier, consumed: false });
        return { receiptId };
      },
      createCheckoutSessionWithConsent: async (_sql, a) => {
        const r = receipts.get(a.receiptId);
        if (!r || r.consumed || r.tenantId !== a.tenantId || r.tier !== a.tier) {
          throw new realConsent.ConsentRequiredError('missing or mismatched receipt');
        }
        r.consumed = true;
        return a.createSession({ 'metadata[consent_receipt_id]': a.receiptId });
      },
    };
    const common = {
      'next/server': { NextResponse },
      '@/app/lib/product-catalog': catalog,
      '@/app/lib/checkout-tiers': { TIERS },
      '@/app/lib/consent-receipt': consentStub,
      '@/app/lib/sales-pause': { salesPaused: () => paused, salesPausedBody: () => ({ error: 'paused', code: 'sales_paused' }) },
      '@/app/lib/password-auth-http': { csrfOk: () => csrf },
      '@/app/lib/customer-session': { CUSTOMER_COOKIE_NAME: 'gatetest_customer' },
      '@/app/lib/verified-account': { accountFromToken: (tok) => (tok === 'signed' ? { state: 'verified', email: 'buyer@acme.test', login: 'AcmeOrg' } : { state: 'signed_out' }) },
      '@/app/lib/db': { getDb: () => async (strings) => (String(strings && strings[0]).includes('account_checkout_claims') ? [{ pack_id: 'claimed' }] : []) },
    };
    const consentRoute = loadTsRoute('app/api/checkout/consent/route.ts', {
      ...common,
      '@lib/client-ip': { clientIp: () => '203.0.113.10' },
      '@/app/lib/scan-evidence-hooks': { recordConsentAccepted: async () => {} },
    });
    const checkoutRoute = loadTsRoute('app/api/checkout/route.ts', {
      ...common,
      https: fakeHttps,
      '@/app/lib/adoption-track': { trackFunnel: async () => {} },
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      '@/app/lib/format-price': { formatCents: (c) => `$${c / 100}` },
      '@/app/lib/site-url': { SITE_URL: BASE },
      '@/app/lib/api-error': { publicError: () => ({ error: 'checkout_failed', code: 'checkout_failed' }) },
    });
    const reqFor = (body) => ({
      json: async () => body,
      headers: new Map([['user-agent', 'test-agent']]),
      cookies: { get: () => (signedIn ? { value: 'signed' } : undefined) },
    });
    return {
      postConsent: (body) => consentRoute.POST(reqFor(body)),
      postCheckout: (body) => checkoutRoute.POST(reqFor(body)),
      receipts,
    };
  }

  it('all 15 checkout SKUs pass consent and checkout validation with exact catalog price and metadata', async () => {
    const h = harness();
    const payloads = [
      ['web_scan', { tier: 'web_scan', url: 'https://example.com' }],
      ['wp_health', { tier: 'wp_health', url: 'https://wp.example.com' }],
      ['quick', { tier: 'quick', repoUrl: 'https://github.com/acme/app' }],
      ['full', { tier: 'full', repoUrl: 'https://github.com/acme/app' }],
      ['scan_fix', { tier: 'scan_fix', repoUrl: 'https://github.com/acme/app' }],
      ['nuclear', { tier: 'nuclear', repoUrl: 'https://github.com/acme/app' }],
      ['continuous', { tier: 'continuous', repoUrl: 'https://github.com/acme/app' }],
      ['mcp', { tier: 'mcp' }],
      ['starter', { tier: 'starter', account: 'attacker' }],
      ['growth', { tier: 'growth', account: 'attacker' }],
      ['scale', { tier: 'scale', account: 'attacker' }],
      ['agency-wp', { tier: 'agency_wp', account: 'attacker' }],
      ['appsec-cloud', { tier: 'appsec_cloud', account: 'attacker' }],
      ['sovereign-compliance', { tier: 'sovereign_compliance', account: 'attacker' }],
    ];
    for (const [skuId, body] of payloads) {
      const beforeCalls = stripeBodies.length;
      const c = await h.postConsent(body);
      assert.equal(c.status, 200, `consent failed for ${skuId}: ${JSON.stringify(c.body)}`);
      assert.ok(c.body.consentReceiptId, skuId);
      const r = await h.postCheckout({ ...body, consentReceiptId: c.body.consentReceiptId });
      assert.equal(r.status, 200, `checkout failed for ${skuId}: ${JSON.stringify(r.body)}`);
      assert.equal(stripeBodies.length, beforeCalls + 1, skuId);
      const p = new URLSearchParams(stripeBodies[stripeBodies.length - 1]);
      const s = catalog.sku(skuId);
      assert.equal(p.get('line_items[0][price_data][unit_amount]'), String(s.priceCents), skuId);
      assert.equal(p.get('metadata[consent_receipt_id]'), c.body.consentReceiptId, skuId);
      if (s.kind === 'org-subscription') {
        assert.equal(p.get('mode'), 'subscription', skuId);
        assert.equal(p.get('metadata[product]'), 'org_plan', skuId);
        assert.equal(p.get('metadata[sku]'), skuId, skuId);
        assert.equal(p.get('metadata[account]'), 'acmeorg', `${skuId} must use session login, never body`);
        assert.equal(p.get('metadata[committer_cap]'), String(s.committerCap), skuId);
        assert.equal(p.get('subscription_data[metadata][committer_cap]'), String(s.committerCap), skuId);
      } else if (s.kind === 'pack-suite') {
        assert.equal(p.get('mode'), 'subscription', skuId);
        assert.equal(p.get('metadata[product]'), 'pack', skuId);
        assert.equal(p.get('metadata[sku]'), skuId, skuId);
        assert.equal(p.get('metadata[account]'), 'acmeorg', `${skuId} must use session login, never body`);
      }
    }
    // 15th SKU: no-slop-gate (dedicated checkout helper + NO_SLOP_TIER consent)
    const nsConsent = await h.postConsent({ tier: NO_SLOP_TIER, owner: 'github.com/acme' });
    assert.equal(nsConsent.status, 200);
    const nsParams = new URLSearchParams(noSlopCheckout.buildCheckoutParams({ ownerScope: 'github.com/acme', baseUrl: BASE }));
    assert.equal(nsParams.get('line_items[0][price_data][unit_amount]'), String(catalog.sku('no-slop-gate').priceCents));
  });

  it('org plans and pack suites also succeed via { sku } and fail closed on signed-out / cross-site / missing consent', async () => {
    const h = harness();
    for (const skuId of ['starter', 'growth', 'scale', 'agency-wp', 'appsec-cloud', 'sovereign-compliance']) {
      const c = await h.postConsent({ sku: skuId });
      assert.equal(c.status, 200, skuId);
      const r = await h.postCheckout({ sku: skuId, consentReceiptId: c.body.consentReceiptId });
      assert.equal(r.status, 200, skuId);
      const noConsent = await h.postCheckout({ sku: skuId });
      assert.equal(noConsent.status, 400, skuId);
      assert.equal(noConsent.body.code, 'consent_required', skuId);
    }
    const callsSoFar = stripeBodies.length;
    const unauth = harness({ signedIn: false });
    for (const body of [{ tier: 'starter' }, { sku: 'starter' }, { tier: 'agency_wp' }, { sku: 'agency-wp' }]) {
      assert.equal((await unauth.postConsent(body)).status, 401, JSON.stringify(body));
      assert.equal((await unauth.postCheckout(body)).status, 401, JSON.stringify(body));
    }
    const xsite = harness({ csrf: false });
    for (const body of [{ tier: 'starter' }, { sku: 'starter' }, { tier: 'agency_wp' }, { sku: 'agency-wp' }]) {
      assert.equal((await xsite.postConsent(body)).status, 403, JSON.stringify(body));
      assert.equal((await xsite.postCheckout(body)).status, 403, JSON.stringify(body));
    }
    assert.equal(stripeBodies.length, callsSoFar, 'refused requests make zero Stripe calls');
  });

  it('all 5 contact SKUs (enterprise, sovereign-appliance, M&A) remain strictly refused with zero Stripe calls', async () => {
    const h = harness();
    for (const id of CONTACT_IDS) {
      assert.equal((await h.postConsent({ sku: id })).status, 400, `consent sku=${id}`);
      assert.equal((await h.postConsent({ tier: id })).status, 400, `consent tier=${id}`);
      assert.equal((await h.postCheckout({ sku: id })).status, 400, `checkout sku=${id}`);
      assert.equal((await h.postCheckout({ tier: id })).status, 400, `checkout tier=${id}`);
      assert.equal((await h.postCheckout({ skus: [id] })).status, 400, `checkout skus=[${id}]`);
    }
    assert.equal(stripeBodies.length, 0);
  });

  it('GATETEST_SALES_PAUSED=1 blocks all 15 checkout SKUs with 503 sales_paused and zero Stripe calls', async () => {
    const h = harness({ paused: true });
    for (const id of SELF_SERVE_IDS) {
      const s = catalog.sku(id);
      const body = id === 'no-slop-gate'
        ? { tier: NO_SLOP_TIER, owner: 'github.com/acme' }
        : { tier: s.checkoutTier, repoUrl: 'https://github.com/acme/app', url: 'https://example.com' };
      const c = await h.postConsent(body);
      assert.equal(c.status, 503, `consent paused ${id}`);
      assert.equal(c.body.code, 'sales_paused', id);
      const r = await h.postCheckout(body);
      assert.equal(r.status, 503, `checkout paused ${id}`);
      assert.equal(r.body.code, 'sales_paused', id);
    }
    const nsRes = await noSlopCheckout.createNoSlopCheckoutSession(
      { owner: 'github.com/acme' },
      {
        env: { GATETEST_SALES_PAUSED: '1', STRIPE_SECRET_KEY: 'sk_test_' + 'z'.repeat(24) },
        stripeRequest: async () => { throw new Error('must not call Stripe while paused'); },
      },
    );
    assert.equal(nsRes.status, 503);
    assert.equal(nsRes.body.code, 'sales_paused');
    assert.equal(stripeBodies.length, 0);
  });
});

describe('real Stripe webhook fulfilment and revocation for Pack Suites and Org Plans (real PostgreSQL 16)', () => {
  let pg;
  let webhook;
  let seq = 0;

  before(async () => {
    pg = startLocalPg();
    if (!pg.available) return;
    const adapter = fromUrl(pg.url, { ...process.env, GATETEST_DB_DRIVER: 'pg' });
    assert.equal((await runMigrations(adapter, SCHEMA_DIR)).status, 'applied');
    gate.useAdapterForTests(adapter);
    process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
    webhook = loadTsRoute('app/api/stripe-webhook/route.ts', {
      '@/app/lib/product-catalog': catalog,
      'next/server': { NextResponse, after: () => {} },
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

  function sendEvent(type, object, created = Math.floor(Date.now() / 1000)) {
    const event = { id: `evt_15_${process.pid}_${++seq}`, type, created, data: { object } };
    const t = Math.floor(Date.now() / 1000);
    const sig = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${JSON.stringify(event)}`).digest('hex');
    return webhook.POST({
      text: async () => JSON.stringify(event),
      headers: new Headers({ 'stripe-signature': `t=${t},v1=${sig}` }),
    });
  }

  for (const [suiteId, , , expectedPacks] of NEW_PACK_SUITES) {
    it(`Pack Suite ${suiteId}: grants ALL packs in suite and NONE from other suites; subscription.deleted revokes them`, async (t) => {
      if (skip(t)) return;
      const acct = `suite-${suiteId}-co`;
      const otherAcct = `suite-${suiteId}-other`;
      const subId = `sub_${suiteId}_1`;
      const otherSubId = `sub_${suiteId}_other`;
      const now = 1900000000 + seq * 100;

      // Control: another account holds a different suite that must not be affected on cancel.
      await sendEvent('checkout.session.completed', {
        id: `cs_other_${suiteId}`, mode: 'subscription', payment_status: 'paid',
        subscription: otherSubId, customer: 'cus_other', customer_email: 'other@test.example',
        metadata: { product: 'pack', sku: 'agency-wp', account: otherAcct },
      }, now);

      // Buy target suite
      const res = await sendEvent('checkout.session.completed', {
        id: `cs_${suiteId}_1`, mode: 'subscription', payment_status: 'paid',
        subscription: subId, customer: `cus_${suiteId}`, customer_email: `${acct}@test.example`,
        metadata: { product: 'pack', sku: suiteId, account: acct },
      }, now + 1);
      assert.equal(res.status, 200);
      assert.deepEqual([...res.body.granted].sort(), expectedPacks);
      assert.deepEqual(await store.listActivePacks(pg.sql, acct), expectedPacks);

      // Negative control: no packs from any other suite or M&A are active for this account
      const otherPacks = Object.keys(catalog.PACK_SUITE_OF).filter((p) => !expectedPacks.includes(p));
      for (const p of otherPacks) {
        assert.equal(await store.hasEntitlement(pg.sql, acct, p), false, `${acct} must not receive ${p}`);
      }

      // Idempotent retry on same session
      const retry = await sendEvent('checkout.session.completed', {
        id: `cs_${suiteId}_1`, mode: 'subscription', payment_status: 'paid',
        subscription: subId, customer: `cus_${suiteId}`, customer_email: `${acct}@test.example`,
        metadata: { product: 'pack', sku: suiteId, account: acct },
      }, now + 2);
      assert.equal(retry.status, 200);
      assert.deepEqual(await store.listActivePacks(pg.sql, acct), expectedPacks);

      // Unpaid lapses access; active restores it
      await sendEvent('customer.subscription.updated', { id: subId, status: 'unpaid' }, now + 10);
      assert.deepEqual(await store.listActivePacks(pg.sql, acct), []);
      await sendEvent('customer.subscription.updated', { id: subId, status: 'active' }, now + 20);
      assert.deepEqual(await store.listActivePacks(pg.sql, acct), expectedPacks);

      // Final cancellation revokes all packs in this suite and leaves the other account untouched
      const del = await sendEvent('customer.subscription.deleted', { id: subId, status: 'canceled' }, now + 30);
      assert.equal(del.status, 200);
      assert.deepEqual(await store.listActivePacks(pg.sql, acct), []);
      assert.ok((await store.listActivePacks(pg.sql, otherAcct)).length > 0, 'other account stays active');
    });
  }

  for (const [planId, , , cap] of NEW_ORG_PLANS) {
    it(`Org Plan ${planId} (cap ${cap}): records cap, allows <= ${cap}, refuses > ${cap}, and revokes cleanly on delete`, async (t) => {
      if (skip(t)) return;
      const acct = `org-${planId}-co`;
      const subId = `sub_org_${planId}`;
      const now = 1910000000 + seq * 100;

      // Before purchase: no active org plan (fail closed)
      assert.equal(await store.getActiveOrgPlan(pg.sql, acct), null);
      assert.equal((await store.checkCommitterCap(pg.sql, acct, 1)).allowed, false);
      assert.equal((await store.checkCommitterCap(pg.sql, acct, 1)).reason, 'no_active_org_plan');

      // Fulfil org plan subscription
      const res = await sendEvent('checkout.session.completed', {
        id: `cs_org_${planId}_1`, mode: 'subscription', payment_status: 'paid',
        subscription: subId, customer: `cus_org_${planId}`, customer_email: `${acct}@test.example`,
        metadata: { product: core.ORG_PLAN_PRODUCT, sku: planId, tier: planId, account: acct, committer_cap: String(cap) },
      }, now);
      assert.equal(res.status, 200);
      assert.equal(res.body.product, core.ORG_PLAN_PRODUCT);
      assert.equal(res.body.planId, planId);
      assert.equal(res.body.committerCap, cap);

      // Active org plan recorded with exact cap and does NOT leak into listActivePacks
      const active = await store.getActiveOrgPlan(pg.sql, acct);
      assert.equal(active.planId, planId);
      assert.equal(active.committerCap, cap);
      assert.equal(active.stripeSubscriptionId, subId);
      assert.deepEqual(await store.listActivePacks(pg.sql, acct), []);

      // Control pair on committer cap
      const atCap = await store.checkCommitterCap(pg.sql, acct, cap);
      assert.equal(atCap.allowed, true);
      assert.equal(atCap.committerCap, cap);
      const overCap = await store.checkCommitterCap(pg.sql, acct, cap + 1);
      assert.equal(overCap.allowed, false);
      assert.equal(overCap.reason, 'committer_cap_exceeded');
      const invalidCount = await store.checkCommitterCap(pg.sql, acct, -1);
      assert.equal(invalidCount.allowed, false);
      assert.equal(invalidCount.reason, 'invalid_committer_count');

      // Unpaid lapses org plan; active restores it
      await sendEvent('customer.subscription.updated', { id: subId, status: 'unpaid' }, now + 10);
      assert.equal(await store.getActiveOrgPlan(pg.sql, acct), null);
      assert.equal((await store.checkCommitterCap(pg.sql, acct, 1)).allowed, false);
      await sendEvent('customer.subscription.updated', { id: subId, status: 'active' }, now + 20);
      assert.equal((await store.getActiveOrgPlan(pg.sql, acct)).committerCap, cap);

      // Subscription deleted permanently revokes org plan
      await sendEvent('customer.subscription.deleted', { id: subId, status: 'canceled' }, now + 30);
      assert.equal(await store.getActiveOrgPlan(pg.sql, acct), null);
      const afterDelete = await store.checkCommitterCap(pg.sql, acct, 1);
      assert.equal(afterDelete.allowed, false);
      assert.equal(afterDelete.reason, 'no_active_org_plan');

      // Replay of completed session after delete must never resurrect the org plan
      const replay = await sendEvent('checkout.session.completed', {
        id: `cs_org_${planId}_1`, mode: 'subscription', payment_status: 'paid',
        subscription: subId, customer: `cus_org_${planId}`, customer_email: `${acct}@test.example`,
        metadata: { product: core.ORG_PLAN_PRODUCT, sku: planId, tier: planId, account: acct, committer_cap: String(cap) },
      }, now + 5);
      assert.equal(replay.status, 200);
      assert.equal(await store.getActiveOrgPlan(pg.sql, acct), null);
    });
  }

  it('org-plan webhook fails closed on missing account, missing subscription, contact SKU (enterprise), unpaid session, or pre-cancelled subscription', async (t) => {
    if (skip(t)) return;
    const now = 1920000000;
    const noAcct = await sendEvent('checkout.session.completed', {
      id: 'cs_org_bad1', mode: 'subscription', payment_status: 'paid', subscription: 'sub_bad1',
      metadata: { product: core.ORG_PLAN_PRODUCT, sku: 'starter', account: '' },
    }, now);
    assert.equal(noAcct.body.note, 'missing_account');

    const noSub = await sendEvent('checkout.session.completed', {
      id: 'cs_org_bad2', mode: 'subscription', payment_status: 'paid', subscription: null,
      metadata: { product: core.ORG_PLAN_PRODUCT, sku: 'starter', account: 'fail-co' },
    }, now + 1);
    assert.equal(noSub.body.note, 'missing_subscription_id');

    const contactSku = await sendEvent('checkout.session.completed', {
      id: 'cs_org_bad3', mode: 'subscription', payment_status: 'paid', subscription: 'sub_bad3',
      metadata: { product: core.ORG_PLAN_PRODUCT, sku: 'enterprise', account: 'fail-co' },
    }, now + 2);
    assert.equal(contactSku.body.note, 'unknown_org_plan_sku');

    const unpaid = await sendEvent('checkout.session.completed', {
      id: 'cs_org_bad4', mode: 'subscription', payment_status: 'unpaid', subscription: 'sub_bad4',
      metadata: { product: core.ORG_PLAN_PRODUCT, sku: 'starter', account: 'fail-co' },
    }, now + 3);
    assert.equal(unpaid.body.note, 'awaiting_payment');

    // Out-of-order: cancellation arrives BEFORE completion
    await sendEvent('customer.subscription.deleted', { id: 'sub_precancel', status: 'canceled' }, now + 50);
    const late = await sendEvent('checkout.session.completed', {
      id: 'cs_org_late', mode: 'subscription', payment_status: 'paid', subscription: 'sub_precancel',
      metadata: { product: core.ORG_PLAN_PRODUCT, sku: 'growth', account: 'fail-co' },
    }, now + 40);
    assert.equal(late.body.note, 'superseded_by_cancellation');

    assert.equal(await store.getActiveOrgPlan(pg.sql, 'fail-co'), null);
  });
});
