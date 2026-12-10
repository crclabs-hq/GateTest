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
});
