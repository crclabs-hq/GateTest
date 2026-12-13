'use strict';
// GT-C.28: the Stripe Sandbox proof harness, pure parts. Control pairs: live key refused / test key accepted,
// no key -> every SKU NOT CHECKED, key file 600 accepted vs 644 / live / missing refused, zero network calls.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const plan = require('../scripts/e2e/stripe-sandbox-plan');
const catalog = require('../website/app/lib/product-catalog.ts');

const TEST_KEY = 'sk_test_' + 'a1B2c3D4e5F6';
const LIVE_KEY = 'sk_live_' + 'a1B2c3D4e5F6';
const FULL_ENV = { STRIPE_SECRET_KEY: TEST_KEY, STRIPE_WEBHOOK_SECRET: 'whsec_x', DATABASE_URL: 'postgres://localhost/t', SESSION_SECRET: 's' };

function noNetwork(fn) {
  const real = globalThis.fetch; let calls = 0;
  globalThis.fetch = () => { calls++; throw new Error('network call'); };
  try { fn(); } finally { globalThis.fetch = real; }
  assert.equal(calls, 0);
}
function keyFile(content, mode) {
  const dir = makeTempDir('c28-');
  const f = path.join(dir, 'stripe-sandbox.env');
  if (content !== null) { fs.writeFileSync(f, content); fs.chmodSync(f, mode); }
  return f;
}

describe('key check', () => {
  it('refuses live keys, accepts test keys', () => {
    noNetwork(() => {
      assert.equal(plan.checkStripeKey(LIVE_KEY).ok, false);
      assert.equal(plan.checkStripeKey('rk_live_' + 'a1B2c3D4e5F6').ok, false);
      assert.equal(plan.checkStripeKey(TEST_KEY).ok, true);
      assert.equal(plan.checkStripeKey('rk_test_' + 'a1B2c3D4e5F6').ok, true);
      assert.equal(plan.checkStripeKey('').ok, false);
    });
  });
  it('a live-key refusal never contains the key', () => {
    assert.ok(!JSON.stringify(plan.checkStripeKey(LIVE_KEY)).includes('a1B2c3'));
  });
});

describe('key file', () => {
  it('600 file with a test key is accepted', () => {
    const r = plan.loadStripeKey({}, keyFile(`STRIPE_SECRET_KEY=${TEST_KEY}\n`, 0o600));
    assert.equal(r.key, TEST_KEY); assert.equal(r.source, 'file');
  });
  it('env wins over the file', () => assert.equal(plan.loadStripeKey({ STRIPE_SECRET_KEY: TEST_KEY }, '/nope').source, 'env'));
  it('644 file, missing file and keyless file are refused with a reason that never holds the key', () => {
    noNetwork(() => {
      const wide = plan.loadStripeKey({}, keyFile(`STRIPE_SECRET_KEY=${TEST_KEY}\n`, 0o644));
      assert.equal(wide.key, null); assert.match(wide.reason, /readable by others/); assert.ok(!wide.reason.includes('a1B2c3'));
      assert.equal(plan.loadStripeKey({}, keyFile(null)).key, null);
      assert.match(plan.loadStripeKey({}, keyFile('OTHER=1\n', 0o600)).reason, /no STRIPE_SECRET_KEY/);
    });
  });
  it('a live key in a 600 file loads but the check refuses it', () => {
    const r = plan.loadStripeKey({}, keyFile(`STRIPE_SECRET_KEY=${LIVE_KEY}\n`, 0o600));
    assert.equal(plan.checkStripeKey(r.key).ok, false);
  });
});

describe('preflight and plan', () => {
  const skus = plan.selfServeSkus(catalog);
  it('the SKU list equals the catalog self-serve set', () => {
    assert.deepEqual(skus.map((s) => s.id), catalog.ALL_SKUS.filter((s) => s.sale === 'checkout').map((s) => s.id));
    assert.ok(skus.length >= 9);
    assert.ok(!skus.some((s) => s.sale !== 'checkout'));
  });
  it('no key: every SKU NOT CHECKED naming the variable; exit is never 0', () => {
    const pre = plan.preflight(skus, {});
    assert.equal(pre.runnable, false);
    assert.ok(pre.results.every((r) => r.state === 'NOT CHECKED' && /STRIPE_SECRET_KEY/.test(r.reason)));
    assert.equal(plan.exitCodeOf(pre.results), 3);
  });
  it('live key: NOT CHECKED with refusal; test key + full env: runnable', () => {
    assert.match(plan.preflight(skus, { ...FULL_ENV, STRIPE_SECRET_KEY: LIVE_KEY }).reason, /live Stripe key is refused/);
    assert.equal(plan.preflight(skus, FULL_ENV).runnable, true);
    assert.match(plan.preflight(skus, { ...FULL_ENV, DATABASE_URL: '' }).reason, /DATABASE_URL/);
  });
  it('every SKU has a plan; subscriptions are exactly the interval SKUs', () => {
    for (const s of skus) { const p = plan.planFor(s); assert.equal(p.sku, s.id); assert.equal(p.subscription, Boolean(s.interval)); assert.ok(p.route.startsWith('/api/')); }
    assert.equal(plan.planFor(skus.find((s) => s.id === 'quick')).fulfilment, 'credit');
  });
  it('exit codes: FAILED 1, all PASSED 0', () => {
    assert.equal(plan.exitCodeOf([{ state: 'PASSED' }, { state: 'FAILED' }]), 1);
    assert.equal(plan.exitCodeOf([{ state: 'PASSED' }]), 0);
  });
});

describe('evidence', () => {
  it('has the shape, hash and optional signature', () => {
    const e = plan.buildEvidence([{ sku: 'quick', state: 'PASSED', checkoutSessionId: 'cs_test_1' }], { now: new Date('2026-12-10T00:00:00Z'), secret: 'k' });
    assert.equal(e.schema, 'gatetest.stripe-sandbox-proof/1');
    assert.match(e.sha256, /^[0-9a-f]{64}$/); assert.match(e.hmacSha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(Object.keys(e.results[0]).sort(), ['at', 'checkoutSessionId', 'reason', 'sku', 'state', 'steps']);
    assert.equal(plan.buildEvidence([], { secret: '' }).hmacSha256, null);
  });
});

describe('delivery verdict (no PASSED without evidence)', () => {
  const skus = plan.selfServeSkus(catalog);
  const byId = (id) => plan.planFor(skus.find((s) => s.id === id));
  it('paid-session: scans row -> PASSED; none -> NOT CHECKED with a reason', () => {
    const p = byId('web_scan');
    assert.equal(plan.deliveryVerdict(p, { scanRows: 1 }).state, 'PASSED');
    assert.equal(plan.deliveryVerdict(p, { fullReportUnlocked: true }).state, 'PASSED');
    assert.equal(p.deliveryRoute, '/api/web/scan');
    assert.equal(byId('wp_health').deliveryRoute, '/api/wp/scan');
    for (const ev of [{}, { scanRows: 0 }, { fullReportUnlocked: false }, { fullReportUnlocked: 'true' }, undefined, null]) {
      const v = plan.deliveryVerdict(p, ev);
      assert.equal(v.state, 'NOT CHECKED'); assert.ok(v.reason);
    }
  });
  it('a failed paid call names its HTTP answer and error; a full report is the positive control', () => {
    const p = byId('web_scan');
    const bad = plan.deliveryVerdict(p, { paidStatus: 500, paidError: '{"code":"scan_failed"}' });
    assert.equal(bad.state, 'NOT CHECKED'); assert.match(bad.reason, /HTTP 500: \{"code":"scan_failed"\}/);
    assert.equal(plan.deliveryVerdict(p, { paidStatus: 200, fullReportUnlocked: true }).state, 'PASSED');
  });
  it('the harness serves the app with turbopack (webpack cannot resolve the engine entry)', () => {
    const infra = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'scripts', 'e2e', 'stripe-sandbox-infra.js'), 'utf8');
    assert.match(infra, /'next', 'dev', '--turbopack'/);
    assert.doesNotMatch(infra, /'--webpack'/);
  });
  it('subscription-row and credit need positive evidence too', () => {
    assert.equal(plan.deliveryVerdict(byId('mcp'), { rowStatus: 'active' }).state, 'PASSED');
    assert.equal(plan.deliveryVerdict(byId('mcp'), { rowStatus: 'canceled' }).state, 'NOT CHECKED');
    assert.equal(plan.deliveryVerdict(byId('quick'), { accountShowsCredit: true, queuedTiers: ['quick'] }).state, 'PASSED');
    assert.equal(plan.deliveryVerdict(byId('quick'), { accountShowsCredit: true, queuedTiers: ['full'] }).state, 'NOT CHECKED');
    assert.equal(plan.deliveryVerdict(byId('quick'), {}).state, 'NOT CHECKED');
  });
  it('an unknown SKU or fulfilment throws instead of passing', () => {
    assert.throws(() => plan.planFor({ id: 'mystery', kind: 'other', priceCents: 1 }), /no Sandbox delivery plan/);
    assert.throws(() => plan.deliveryVerdict({ sku: 'x', fulfilment: 'entitlement' }, { scanRows: 9 }), /unknown fulfilment/);
  });
  it('runner disables Playwright HTML report server so failed runs exit cleanly (control: uses list reporter)', () => {
    const runner = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'e2e', 'stripe-sandbox-proof.js'), 'utf8');
    assert.match(runner, /PLAYWRIGHT_HTML_OPEN:\s*'never'/);
    assert.match(runner, /'--reporter=list'/);
  });
  it('consentBodyFor shapes GT-C.7 consent payloads for direct tiers, no-slop-gate, and cart SKUs', () => {
    const helpers = require('../scripts/e2e/stripe-sandbox-helpers');
    const web = helpers.consentBodyFor(byId('web_scan'));
    assert.equal(web.tier, 'web_scan'); assert.equal(web.termsAccepted, true); assert.equal(web.immediateDeliveryWaiver, true);
    const ns = helpers.consentBodyFor(byId('no-slop-gate'));
    assert.equal(ns.tier, 'no_slop_gate'); assert.equal(ns.owner, 'gatetest-sandbox');
    const cart = helpers.consentBodyFor(byId('quick'));
    assert.equal(cart.tier, 'cart'); assert.deepEqual(cart.skus, ['quick']);
  });
});
