'use strict';
/**
 * GT-C.12 self-serve cancel: goes through the EXISTING billing-portal path only
 * (POST /v1/billing_portal/sessions, via lib/billing-portal.js createPortalSession),
 * tenant-scoped, same-origin only. Control pair: A reaches the portal for A's customer
 * only; B's customer, an unknown tenant and complimentary rows reach nothing.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { openCancelPortal, findPortalCustomers } = require('../website/app/api/account/cancel/cancel-core.js');

function fakeDb(tables) {
  const sql = () => { throw new Error('use transaction'); };
  sql.transaction = async (fn) => fn((strings, ...values) => {
    const q = strings.join('?').replace(/\s+/g, ' ');
    if (/set_config/.test(q)) return [];
    const t = /FROM (\w+)/.exec(q)[1];
    if (tables[t] instanceof Error) throw tables[t];
    if (t === 'account_entitlements') {
      return (tables[t] || []).filter((r) => String(r.customer_email || '').toLowerCase() === values[0]
        && (!/status = 'active'/.test(q) || r.status === 'active')
        && (!/stripe_subscription_id IS NOT NULL/.test(q) || r.stripe_subscription_id != null)
        && (!/stripe_customer_id IS NOT NULL/.test(q) || r.stripe_customer_id != null));
    }
    return (tables[t] || []).filter((r) => r.customer_email === values[0] && (!/status = 'active'/.test(q) || r.status === 'active'));
  });
  return sql;
}
const tables = () => ({
  continuous_subscriptions: [
    { customer_email: 'mine@example.com', stripe_customer_id: 'cus_MINE123456', status: 'active' },
    { customer_email: 'mine@example.com', stripe_customer_id: 'cus_OLD1234567', status: 'canceled' },
    { customer_email: 'theirs@example.com', stripe_customer_id: 'cus_THEIRS12345', status: 'active' },
  ],
  mcp_subscriptions: [{ customer_email: 'mine@example.com', stripe_customer_id: 'complimentary:abc', status: 'active' }],
});

describe('account cancel via the billing portal', () => {
  it('opens a portal session for my active customer only, and calls only the portal-session endpoint', async () => {
    const calls = [];
    const stripe = async (method, p, body) => { calls.push({ method, p, body }); return { url: 'https://billing.stripe.test/p/abc' }; };
    const r = await openCancelPortal(fakeDb(tables()), 'Mine@Example.com', stripe, 'https://gatetest.test/');
    assert.strictEqual(r.state, 'portal');
    assert.deepStrictEqual(r.portals, [{ product: 'continuous', url: 'https://billing.stripe.test/p/abc' }]);
    assert.strictEqual(calls.length, 1);
    assert.deepStrictEqual([calls[0].method, calls[0].p], ['POST', '/v1/billing_portal/sessions']);
    const params = new URLSearchParams(calls[0].body);
    assert.strictEqual(params.get('customer'), 'cus_MINE123456');
    assert.strictEqual(params.get('return_url'), 'https://gatetest.test/account');
    assert.ok(!/THEIRS|OLD1234|complimentary/.test(JSON.stringify(calls)));
  });

  it('control: another tenant is untouched; an account with no subscription says none, calling nothing', async () => {
    let n = 0;
    const stripe = async () => { n += 1; return { url: 'https://x.test' }; };
    const r = await openCancelPortal(fakeDb(tables()), 'nobody@example.com', stripe, 'https://gatetest.test');
    assert.strictEqual(r.state, 'none');
    assert.strictEqual(n, 0);
    assert.deepStrictEqual((await findPortalCustomers(fakeDb(tables()), 'theirs@example.com')).map((c) => c.customerId), ['cus_THEIRS12345']);
  });

  it('never reports success when Stripe fails or returns no url, and leaks no Stripe text', async () => {
    const thrown = await openCancelPortal(fakeDb(tables()), 'mine@example.com', async () => { throw new Error('sk_live_secret boom'); }, 'https://gatetest.test');
    assert.strictEqual(thrown.state, 'failed');
    assert.ok(!JSON.stringify(thrown).includes('sk_live'));
    const nourl = await openCancelPortal(fakeDb(tables()), 'mine@example.com', async () => ({}), 'https://gatetest.test');
    assert.strictEqual(nourl.state, 'failed');
  });

  it('no new Stripe API: only the existing portal helper reaches Stripe; nothing local changes', () => {
    const core = fs.readFileSync(path.join(__dirname, '../website/app/api/account/cancel/cancel-core.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    assert.ok(!/UPDATE\s|DELETE\s|INSERT\s|\/v1\/|stripeRequestFn\(|https/.test(core.replace(/https?:\/\/\S+/g, '')));
    assert.match(core, /createPortalSession/);
    const route = fs.readFileSync(path.join(__dirname, '../website/app/api/account/cancel/route.ts'), 'utf8');
    assert.ok(!/\/v1\/|cancel_at_period_end/.test(route));
  });

  it('route: same-origin check runs first, then session; reads no request body', () => {
    const src = fs.readFileSync(path.join(__dirname, '../website/app/api/account/cancel/route.ts'), 'utf8');
    assert.ok(src.indexOf('csrfOk(req)') < src.indexOf('sessionAccount()'));
    assert.match(src, /cross_origin[\s\S]*403/);
    assert.match(src, /signed_out[\s\S]*401/);
    assert.match(src, /emailNotVerified/);
    assert.ok(!/req\.json|readJsonBody|formData/.test(src));
    assert.ok(!/export (async )?function (GET|PUT|DELETE)/.test(src));
  });

  it('opens a portal session for an account with ONLY an active paid pack subscription (strictly by verified customer_email)', async () => {
    const calls = [];
    const stripe = async (method, p, body) => { calls.push({ method, p, body }); return { url: `https://billing.stripe.test/p/${calls.length}` }; };
    const db = fakeDb({
      account_entitlements: [
        { account_scope: 'pack-only-org', customer_email: 'packonly@example.com', status: 'active', stripe_subscription_id: 'sub_pack_1', stripe_customer_id: 'cus_PACKONLY1234' },
        { account_scope: 'other-org', customer_email: 'other@example.com', status: 'active', stripe_subscription_id: 'sub_other', stripe_customer_id: 'cus_OTHER999999' },
      ],
    });
    const r = await openCancelPortal(db, 'PackOnly@Example.com', stripe, 'https://gatetest.test/');
    assert.strictEqual(r.state, 'portal');
    assert.deepStrictEqual(r.portals, [{ product: 'packs', url: 'https://billing.stripe.test/p/1' }]);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(new URLSearchParams(calls[0].body).get('customer'), 'cus_PACKONLY1234');
    assert.ok(!/OTHER999999/.test(JSON.stringify(calls)));
  });

  it('deduplicates a shared Stripe customer across Continuous and Packs, and opens both when distinct', async () => {
    const sharedCalls = [];
    const sharedDb = fakeDb({
      ...tables(),
      account_entitlements: [
        { account_scope: 'mine-org', customer_email: 'mine@example.com', status: 'active', stripe_subscription_id: 'sub_p1', stripe_customer_id: 'cus_MINE123456' },
      ],
    });
    const shared = await openCancelPortal(sharedDb, 'mine@example.com', async (_m, _p, b) => { sharedCalls.push(b); return { url: 'https://billing.stripe.test/p/s' }; }, 'https://gatetest.test');
    assert.strictEqual(shared.state, 'portal');
    assert.strictEqual(sharedCalls.length, 1);
    assert.deepStrictEqual(shared.portals, [{ product: 'continuous', url: 'https://billing.stripe.test/p/s' }]);

    const multiCalls = [];
    const multiDb = fakeDb({
      ...tables(),
      account_entitlements: [
        { account_scope: 'mine-org', customer_email: 'mine@example.com', status: 'active', stripe_subscription_id: 'sub_p2', stripe_customer_id: 'cus_PACK999999' },
      ],
    });
    const multi = await openCancelPortal(multiDb, 'mine@example.com', async (_m, _p, b) => { multiCalls.push(new URLSearchParams(b).get('customer')); return { url: `https://billing.stripe.test/p/${multiCalls.length}` }; }, 'https://gatetest.test');
    assert.strictEqual(multi.state, 'portal');
    assert.deepStrictEqual(multiCalls, ['cus_MINE123456', 'cus_PACK999999']);
    assert.deepStrictEqual(multi.portals.map((p) => p.product), ['continuous', 'packs']);
  });

  it('control: revoked pack, one-time pack, complimentary id, and cross-tenant login collision produce none', async () => {
    let calls = 0;
    const stripe = async () => { calls += 1; return { url: 'https://billing.stripe.test/p/nope' }; };
    const db = fakeDb({
      account_entitlements: [
        { account_scope: 'clean-org', customer_email: 'clean@example.com', status: 'revoked', stripe_subscription_id: 'sub_rev', stripe_customer_id: 'cus_REVOKED1234' },
        { account_scope: 'clean-org', customer_email: 'clean@example.com', status: 'active', stripe_subscription_id: null, stripe_customer_id: 'cus_ONETIME1234' },
        { account_scope: 'clean-org', customer_email: 'clean@example.com', status: 'active', stripe_subscription_id: 'sub_comp', stripe_customer_id: 'complimentary:pack' },
        // Cross-tenant login collision: victim has account_scope 'alice' (same local-part login as attacker alice@attacker.test)
        { account_scope: 'alice', customer_email: 'alice@victim.test', status: 'active', stripe_subscription_id: 'sub_victim', stripe_customer_id: 'cus_VICTIM12345' },
      ],
    });
    const clean = await openCancelPortal(db, 'clean@example.com', stripe, 'https://gatetest.test');
    assert.strictEqual(clean.state, 'none');
    assert.deepStrictEqual(clean.portals, []);
    const attacker = await openCancelPortal(db, 'alice@attacker.test', stripe, 'https://gatetest.test');
    assert.strictEqual(attacker.state, 'none');
    assert.deepStrictEqual(attacker.portals, []);
    assert.strictEqual(calls, 0);
  });

  it('control pair: missing table/column (42P01/42703) degrades cleanly, while real DB outages (57P01/ECONNRESET) reject', async () => {
    for (const code of ['42703', '42P01']) {
      const db = fakeDb({ ...tables(), account_entitlements: Object.assign(new Error(`pg ${code}`), { code }) });
      const r = await openCancelPortal(db, 'mine@example.com', async () => ({ url: 'https://billing.stripe.test/p/ok' }), 'https://gatetest.test');
      assert.strictEqual(r.state, 'portal');
      assert.deepStrictEqual(r.portals, [{ product: 'continuous', url: 'https://billing.stripe.test/p/ok' }]);
    }
    for (const code of ['57P01', 'ECONNRESET']) {
      const db = fakeDb({ ...tables(), account_entitlements: Object.assign(new Error(`db outage ${code}`), { code }) });
      await assert.rejects(() => openCancelPortal(db, 'mine@example.com', async () => ({ url: 'https://billing.stripe.test/p/ok' }), 'https://gatetest.test'), { code });
    }
  });

  it('sessionCustomerEmail falls back past whitespace customer_email and add-on route requires verified e-mail', () => {
    const { sessionCustomerEmail } = require('../src/core/account-entitlements');
    assert.strictEqual(sessionCustomerEmail({ customer_email: '   ', customer_details: { email: 'FallBack@Acme.test' } }), 'fallback@acme.test');
    assert.strictEqual(sessionCustomerEmail({ customer_email: 'Top@Acme.test', customer_details: { email: 'other@acme.test' } }), 'top@acme.test');
    assert.strictEqual(sessionCustomerEmail({ customer_email: '   ' }), null);
    const addonRoute = fs.readFileSync(path.join(__dirname, '../website/app/api/account/packs/add-on/route.ts'), 'utf8');
    assert.match(addonRoute, /emailNotVerified\(\)/);
    assert.ok(addonRoute.indexOf('emailNotVerified()') < addonRoute.indexOf('addPackToSubscription('));
  });
});
