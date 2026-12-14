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
    for (const id of ['starter', 'growth', 'scale', 'agency-wp', 'appsec-cloud', 'sovereign-compliance']) {
      const p = plan.planFor(skus.find((s) => s.id === id));
      assert.equal(p.route, '/api/checkout', id);
      assert.deepEqual(p.body, { sku: id }, id);
      assert.equal(p.fulfilment, 'subscription-row', id);
      assert.equal(p.table, 'account_entitlements', id);
      assert.equal(p.cancelStatus, 'revoked', id);
      assert.equal(p.signedIn, true, id);
    }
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
    assert.equal(plan.deliveryVerdict(byId('starter'), { rowStatus: 'active' }).state, 'PASSED');
    assert.equal(plan.deliveryVerdict(byId('starter'), { rowStatus: 'revoked' }).state, 'NOT CHECKED');
    assert.equal(plan.deliveryVerdict(byId('agency-wp'), { rowStatus: 'active' }).state, 'PASSED');
    assert.equal(plan.deliveryVerdict(byId('agency-wp'), { rowStatus: 'mixed' }).state, 'NOT CHECKED');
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
  it('consentBodyFor shapes GT-C.7 consent payloads for direct tiers, no-slop-gate, account SKUs, and cart SKUs', () => {
    const helpers = require('../scripts/e2e/stripe-sandbox-helpers');
    const web = helpers.consentBodyFor(byId('web_scan'));
    assert.equal(web.tier, 'web_scan'); assert.equal(web.termsAccepted, true); assert.equal(web.immediateDeliveryWaiver, true);
    const ns = helpers.consentBodyFor(byId('no-slop-gate'));
    assert.equal(ns.tier, 'no_slop_gate'); assert.equal(ns.owner, 'gatetest-sandbox');
    const org = helpers.consentBodyFor(byId('starter'));
    assert.equal(org.sku, 'starter'); assert.equal(org.termsAccepted, true);
    const suite = helpers.consentBodyFor(byId('agency-wp'));
    assert.equal(suite.sku, 'agency-wp'); assert.equal(suite.termsAccepted, true);
    const cart = helpers.consentBodyFor(byId('quick'));
    assert.equal(cart.tier, 'cart'); assert.deepEqual(cart.skus, ['quick']);
  });
});

describe('three-state honesty & audit regressions (GT-C.28)', () => {
  const helpers = require('../scripts/e2e/stripe-sandbox-helpers');

  it('exitCodeOf refuses empty or non-array results (returns 3 NOT CHECKED, never 0)', () => {
    assert.equal(plan.exitCodeOf([]), 3);
    assert.equal(plan.exitCodeOf(null), 3);
    assert.equal(plan.exitCodeOf([{ state: 'PASSED' }]), 0);
  });

  it('reconcileResults catches partial runs and non-zero Playwright exits (control: complete clean run -> 0)', () => {
    const expected = [{ id: 'web_scan' }, { id: 'wp_health' }];
    const partialCrash = plan.reconcileResults(expected, [{ sku: 'web_scan', state: 'PASSED' }], 1);
    assert.equal(partialCrash.length, 2);
    assert.equal(partialCrash[1].sku, 'wp_health');
    assert.equal(partialCrash[1].state, 'FAILED');
    assert.equal(plan.exitCodeOf(partialCrash), 1);

    const partialZero = plan.reconcileResults(expected, [{ sku: 'web_scan', state: 'PASSED' }], 0);
    assert.equal(partialZero[1].state, 'NOT CHECKED');
    assert.equal(plan.exitCodeOf(partialZero), 3);

    const crashAfterPass = plan.reconcileResults(expected, [{ sku: 'web_scan', state: 'PASSED' }, { sku: 'wp_health', state: 'PASSED' }], 1);
    assert.equal(plan.exitCodeOf(crashAfterPass), 1);
    assert.ok(crashAfterPass.some((r) => r.sku === '_playwright' && r.state === 'FAILED'));

    const clean = plan.reconcileResults(expected, [{ sku: 'web_scan', state: 'PASSED' }, { sku: 'wp_health', state: 'PASSED' }], 0);
    assert.equal(plan.exitCodeOf(clean), 0);
  });

  it('mailGap fallback is restricted to key-mail SKUs and unresolved mailGap never emits PASSED', () => {
    assert.equal(helpers.canFallbackMailGap({ delivered: false, keyKind: undefined, fulfilment: 'subscription-row' }), false);
    assert.equal(helpers.canFallbackMailGap({ delivered: false, keyKind: 'mcp', fulfilment: 'subscription-row' }), true);
    assert.equal(helpers.canFallbackMailGap({ delivered: true, keyKind: 'mcp', fulfilment: 'subscription-row' }), false);

    const unresolved = helpers.finalizeSkuState({ verdict: { state: 'PASSED' }, mailGap: true });
    assert.equal(unresolved.state, 'NOT CHECKED');
    assert.match(unresolved.reason, /stripe_events/);
    const clean = helpers.finalizeSkuState({ verdict: { state: 'PASSED' }, mailGap: false });
    assert.equal(clean.state, 'PASSED');
  });

  it('verifyNoAutomaticRefund resolves subscription invoices and never swallows Stripe errors into PASSED', async () => {
    const calls = [];
    const fake = (map) => async (m, route) => {
      calls.push(`${m} ${route}`);
      if (map[route] instanceof Error) throw map[route];
      return map[route];
    };

    const directOk = await helpers.verifyNoAutomaticRefund({ payment_intent: 'pi_1' }, fake({ '/v1/refunds?payment_intent=pi_1&limit=5': { data: [] } }));
    assert.equal(directOk.state, 'PASSED');

    const directFound = await helpers.verifyNoAutomaticRefund({ payment_intent: 'pi_2' }, fake({ '/v1/refunds?payment_intent=pi_2&limit=5': { data: [{ id: 're_1' }] } }));
    assert.equal(directFound.state, 'FAILED');

    const subViaInv = await helpers.verifyNoAutomaticRefund(
      { payment_intent: null, invoice: 'in_1' },
      fake({ '/v1/invoices/in_1': { payment_intent: 'pi_sub1' }, '/v1/refunds?payment_intent=pi_sub1&limit=5': { data: [] } }),
    );
    assert.equal(subViaInv.state, 'PASSED');

    const subViaInvoicePayments = await helpers.verifyNoAutomaticRefund(
      { payment_intent: null, invoice: 'in_basil' },
      fake({
        '/v1/invoices/in_basil': { id: 'in_basil' },
        '/v1/invoice_payments?invoice=in_basil&limit=5': { data: [{ payment: { payment_intent: 'pi_basil' } }] },
        '/v1/refunds?payment_intent=pi_basil&limit=5': { data: [] },
      }),
    );
    assert.equal(subViaInvoicePayments.state, 'PASSED');

    const unresolved = await helpers.verifyNoAutomaticRefund({ payment_intent: null, invoice: null }, fake({}));
    assert.equal(unresolved.state, 'NOT CHECKED');

    const apiErr = await helpers.verifyNoAutomaticRefund(
      { payment_intent: 'pi_err' },
      fake({ '/v1/refunds?payment_intent=pi_err&limit=5': new Error('Stripe GET /v1/refunds: rate limited') }),
    );
    assert.equal(apiErr.state, 'NOT CHECKED');
    assert.match(apiErr.reason, /rate limited/);
    assert.ok(calls.length >= 6);
  });

  it('formatFailureReason preserves Expected/Received lines across blank lines', () => {
    const msg = '\x1b[31mError: checkout for web_scan\x1b[0m\n\nexpect(received).toBe(expected)\n\nExpected: 200\nReceived: 400\n\n  at foo.ts:1';
    const out = helpers.formatFailureReason(new Error(msg));
    assert.match(out, /checkout for web_scan/);
    assert.match(out, /Expected: 200/);
    assert.match(out, /Received: 400/);
  });

  it('infra cleans up active processes on SIGINT/SIGTERM before exiting', () => {
    const infraSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'e2e', 'stripe-sandbox-infra.js'), 'utf8');
    assert.match(infraSrc, /stopAll\(\)\.finally\(\(\) => process\.exit\(130\)\)/);
  });

  it('subscriptionStatus uses fixed parameterized queries for every subscription SKU table and rejects injected tables', async () => {
    const skus = plan.selfServeSkus(catalog).map((s) => plan.planFor(s)).filter((p) => p.fulfilment === 'subscription-row');
    assert.ok(skus.length >= 9);
    const seen = [];
    const fakeSql = {
      query: async (text, params) => {
        seen.push({ text, params });
        return [{ status: 'active' }];
      },
    };
    for (const p of skus) {
      const st = await helpers.subscriptionStatus(fakeSql, p.table, 'sub_test_123');
      assert.equal(st, 'active');
    }
    const expectedQuery = {
      continuous_subscriptions: 'SELECT status FROM continuous_subscriptions WHERE stripe_subscription_id = $1',
      mcp_subscriptions: 'SELECT status FROM mcp_subscriptions WHERE stripe_subscription_id = $1',
      no_slop_gate_subscriptions: 'SELECT status FROM no_slop_gate_subscriptions WHERE stripe_subscription_id = $1',
      account_entitlements: 'SELECT status FROM account_entitlements WHERE stripe_subscription_id = $1',
    };
    assert.equal(seen.length, skus.length);
    for (let i = 0; i < skus.length; i++) {
      assert.equal(seen[i].text, expectedQuery[skus[i].table]);
      assert.deepEqual(seen[i].params, ['sub_test_123']);
    }

    const beforeInvalid = seen.length;
    for (const badTable of ['mcp_subscriptions; DROP TABLE stripe_events;--', 'users', '', null, undefined]) {
      await assert.rejects(() => helpers.subscriptionStatus(fakeSql, badTable, 'sub_test_123'), /unsupported subscription table/);
    }
    assert.equal(seen.length, beforeInvalid, 'unknown/injected table names must never execute a SQL query');

    const emptySql = { query: async () => [] };
    assert.equal(await helpers.subscriptionStatus(emptySql, 'mcp_subscriptions', 'sub_missing'), undefined);
    assert.equal(await helpers.subscriptionStatus(emptySql, 'account_entitlements', 'sub_missing'), undefined);
    assert.equal(await helpers.subscriptionStatus({ query: async () => [{ status: 'active' }, { status: 'active' }] }, 'account_entitlements', 'sub_suite'), 'active');
    assert.equal(await helpers.subscriptionStatus({ query: async () => [{ status: 'revoked' }, { status: 'revoked' }] }, 'account_entitlements', 'sub_suite'), 'revoked');
    assert.equal(await helpers.subscriptionStatus({ query: async () => [{ status: 'active' }, { status: 'revoked' }] }, 'account_entitlements', 'sub_suite'), 'mixed');

    let pollCount = 0;
    const cancelSql = {
      query: async (text, params) => {
        pollCount++;
        assert.equal(text, 'SELECT status FROM continuous_subscriptions WHERE stripe_subscription_id = $1');
        assert.deepEqual(params, ['sub_cancel_1']);
        return [{ status: pollCount >= 2 ? 'canceled' : 'active' }];
      },
    };
    assert.equal(await helpers.waitSubscriptionCanceled(cancelSql, 'continuous_subscriptions', 'sub_cancel_1', 0), 'canceled');
    assert.equal(pollCount, 2);

    let entPolls = 0;
    const revokeSql = {
      query: async (text, params) => {
        entPolls++;
        assert.equal(text, 'SELECT status FROM account_entitlements WHERE stripe_subscription_id = $1');
        assert.deepEqual(params, ['sub_ent_1']);
        return entPolls >= 2 ? [{ status: 'revoked' }, { status: 'revoked' }] : [{ status: 'active' }, { status: 'active' }];
      },
    };
    assert.equal(await helpers.waitSubscriptionCanceled(revokeSql, 'account_entitlements', 'sub_ent_1', 0), 'revoked');
    assert.equal(entPolls, 2);
    await assert.rejects(() => helpers.waitSubscriptionCanceled(fakeSql, 'bad_table', 'sub_cancel_1', 0), /unsupported subscription table/);

    const helpersSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'e2e', 'stripe-sandbox-helpers.js'), 'utf8');
    assert.doesNotMatch(helpersSrc, /sql\.query\s*\(\s*`[^`]*\$\{/);
    assert.doesNotMatch(helpersSrc, /sql`[^`]*\$\{/);
  });

  it('consentSessionParams keeps Stripe ToS required on live/unset keys and allows test-key-only Sandbox opt-in', () => {
    const { consentSessionParams } = require('../website/app/lib/consent-receipt');
    const receipt = { business_in_trade: 'business', terms_version: '2026-12-10' };
    const defaultParams = consentSessionParams('cr_1', receipt, { STRIPE_SECRET_KEY: 'sk_test_abc' });
    assert.equal(defaultParams['consent_collection[terms_of_service]'], 'required');
    assert.equal(defaultParams['metadata[consent_receipt_id]'], 'cr_1');

    const testOptIn = consentSessionParams('cr_2', receipt, { STRIPE_SECRET_KEY: 'sk_test_abc', GATETEST_SANDBOX_SKIP_STRIPE_TOS: '1' });
    assert.equal(testOptIn['consent_collection[terms_of_service]'], undefined);
    assert.equal(testOptIn['tax_id_collection[enabled]'], 'true');
    assert.equal(testOptIn['metadata[consent_receipt_id]'], 'cr_2');

    const rkTestOptIn = consentSessionParams('cr_3', receipt, { STRIPE_SECRET_KEY: 'rk_test_abc', GATETEST_SANDBOX_SKIP_STRIPE_TOS: '1' });
    assert.equal(rkTestOptIn['consent_collection[terms_of_service]'], undefined);

    for (const liveKey of ['sk_live_abc', 'rk_live_abc', '']) {
      const locked = consentSessionParams('cr_live', receipt, { STRIPE_SECRET_KEY: liveKey, GATETEST_SANDBOX_SKIP_STRIPE_TOS: '1' });
      assert.equal(locked['consent_collection[terms_of_service]'], 'required', `must never skip Stripe ToS for key="${liveKey}"`);
    }
  });
});
