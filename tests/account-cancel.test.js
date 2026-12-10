'use strict';
/** GT-C.12 self-serve cancel: cancel_at_period_end only, tenant-scoped, same-origin only. */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { cancelAtPeriodEnd, findCancellable } = require('../website/app/api/account/cancel/cancel-core.js');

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
    { customer_email: 'mine@example.com', stripe_subscription_id: 'sub_MINE123456', status: 'active' },
    { customer_email: 'mine@example.com', stripe_subscription_id: 'sub_OLD1234567', status: 'canceled' },
    { customer_email: 'theirs@example.com', stripe_subscription_id: 'sub_THEIRS12345', status: 'active' },
  ],
  mcp_subscriptions: [{ customer_email: 'mine@example.com', stripe_subscription_id: 'complimentary:abc', status: 'active' }],
});

describe('account cancel', () => {
  it('sets cancel_at_period_end on my active subscription only, via POST /v1/subscriptions/:id', async () => {
    const calls = [];
    const stripe = async (method, p, body) => { calls.push({ method, p, body }); return { cancel_at_period_end: true, current_period_end: 1800000000 }; };
    const r = await cancelAtPeriodEnd(fakeDb(tables()), 'Mine@Example.com', stripe);
    assert.strictEqual(r.state, 'cancelling');
    assert.deepStrictEqual(calls, [{ method: 'POST', p: '/v1/subscriptions/sub_MINE123456', body: 'cancel_at_period_end=true' }]);
    assert.ok(r.subscriptions[0].accessUntil.startsWith('2027-'));
    assert.ok(!JSON.stringify(calls).includes('THEIRS') && !JSON.stringify(calls).includes('OLD'));
  });

  it('control: another tenant is untouched; an account with no subscription says none, calling nothing', async () => {
    let n = 0;
    const stripe = async () => { n += 1; return { cancel_at_period_end: true }; };
    const r = await cancelAtPeriodEnd(fakeDb(tables()), 'nobody@example.com', stripe);
    assert.strictEqual(r.state, 'none');
    assert.strictEqual(n, 0);
    assert.deepStrictEqual((await findCancellable(fakeDb(tables()), 'theirs@example.com')).map((s) => s.id), ['sub_THEIRS12345']);
  });

  it('never reports success when Stripe does not confirm or throws', async () => {
    const unconfirmed = await cancelAtPeriodEnd(fakeDb(tables()), 'mine@example.com', async () => ({ cancel_at_period_end: false }));
    assert.strictEqual(unconfirmed.state, 'failed');
    const thrown = await cancelAtPeriodEnd(fakeDb(tables()), 'mine@example.com', async () => { throw new Error('sk_live_secret boom'); });
    assert.strictEqual(thrown.state, 'failed');
    assert.ok(!JSON.stringify(thrown).includes('sk_live'));
  });

  it('local status is never changed and no price is sent (access runs to period end)', () => {
    const core = fs.readFileSync(path.join(__dirname, '../website/app/api/account/cancel/cancel-core.js'), 'utf8');
    assert.ok(!/UPDATE\s|DELETE\s|items\[|price/i.test(core.replace(/\/\*[\s\S]*?\*\//g, '')));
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
