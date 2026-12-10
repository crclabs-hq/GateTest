const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const lib = path.resolve(__dirname, '..', 'website', 'app', 'lib');
let annual, catalog;
try {
  annual = require(path.join(lib, 'checkout-annual.js'));
  catalog = require(path.join(lib, 'product-catalog.ts'));
} catch {
  test('checkout-annual skipped: runtime cannot require .ts (needs Node >= 22.18)', { skip: true }, () => {});
}
if (annual) {
  const open = { GATETEST_SALES_PAUSED: '0', STRIPE_SECRET_KEY: 'sk_test_fake', NEXT_PUBLIC_BASE_URL: 'https://example.test' };
  const fakeFetch = (calls, reply) => async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => reply || { id: 'cs_test_1', url: 'https://stripe.test/c' } };
  };
  const form = (calls) => new URLSearchParams(calls[0].init.body);

  test('annual is 10x monthly for every monthly SKU, derived from the catalog', () => {
    const monthly = catalog.ALL_SKUS.filter((s) => s.interval === 'month');
    const out = annual.annualSkus();
    assert.ok(monthly.length > 0);
    assert.strictEqual(out.length, monthly.length);
    for (const m of monthly) {
      const a = out.find((x) => x.baseId === m.id);
      assert.strictEqual(a.priceCents, m.priceCents * 10);
      assert.strictEqual(a.savedCents, m.priceCents * 2);
      assert.strictEqual(a.interval, 'year');
    }
    assert.strictEqual(annual.annualOf(catalog.sku('web_scan')), null, 'one-time SKU has no annual');
  });

  test('subscription session carries tax, tax-id and annual price', async () => {
    const calls = [];
    const r = await annual.createTaxAwareCheckoutSession({
      input: { skuId: 'continuous', annual: true, customerId: 'cus_1' }, env: open, fetchImpl: fakeFetch(calls),
    });
    assert.strictEqual(r.ok, true);
    const f = form(calls);
    assert.strictEqual(f.get('mode'), 'subscription');
    assert.strictEqual(f.get('line_items[0][price_data][unit_amount]'), String(catalog.sku('continuous').priceCents * 10));
    assert.strictEqual(f.get('line_items[0][price_data][recurring][interval]'), 'year');
    assert.strictEqual(f.get('automatic_tax[enabled]'), 'true');
    assert.strictEqual(f.get('tax_id_collection[enabled]'), 'true');
    assert.strictEqual(f.get('customer_update[name]'), 'auto');
    assert.strictEqual(f.get('customer_update[address]'), 'auto');
    assert.strictEqual(f.get('invoice_creation[enabled]'), null, 'subscriptions invoice natively');
  });

  test('one-time session enables invoice_creation; no customer asks for a billing address', async () => {
    const calls = [];
    await annual.createTaxAwareCheckoutSession({ input: { skuId: 'quick', repoUrl: 'https://x/y' }, env: open, fetchImpl: fakeFetch(calls) });
    const f = form(calls);
    assert.strictEqual(f.get('mode'), 'payment');
    assert.strictEqual(f.get('invoice_creation[enabled]'), 'true');
    assert.strictEqual(f.get('billing_address_collection'), 'required');
    assert.strictEqual(f.get('customer_update[name]'), null);
    assert.strictEqual(f.get('automatic_tax[enabled]'), 'true');
  });

  test('refusals never reach Stripe (control pair)', async () => {
    const calls = [];
    const f = fakeFetch(calls);
    const paused = await annual.createTaxAwareCheckoutSession({ input: { skuId: 'quick' }, env: { ...open, GATETEST_SALES_PAUSED: '1' }, fetchImpl: f });
    assert.strictEqual(paused.status, 503);
    assert.strictEqual((await annual.createTaxAwareCheckoutSession({ input: { skuId: 'quick' }, env: { GATETEST_SALES_PAUSED: '0' }, fetchImpl: f })).status, 503);
    assert.strictEqual((await annual.createTaxAwareCheckoutSession({ input: { skuId: 'nope' }, env: open, fetchImpl: f })).status, 400);
    assert.strictEqual((await annual.createTaxAwareCheckoutSession({ input: { skuId: 'quick', annual: true }, env: open, fetchImpl: f })).status, 400);
    assert.strictEqual((await annual.createTaxAwareCheckoutSession({ input: { skuId: 'starter' }, env: open, fetchImpl: f })).status, 400, 'waitlist SKU');
    assert.strictEqual(calls.length, 0);
  });

  test('Stripe error and network failure map to 400 and 500', async () => {
    const e = await annual.createTaxAwareCheckoutSession({ input: { skuId: 'quick' }, env: open, fetchImpl: fakeFetch([], { error: { message: 'bad' } }) });
    assert.deepStrictEqual([e.ok, e.status, e.error], [false, 400, 'bad']);
    const n = await annual.createTaxAwareCheckoutSession({ input: { skuId: 'quick' }, env: open, fetchImpl: async () => { throw new Error('down'); } });
    assert.deepStrictEqual([n.ok, n.status], [false, 500]);
  });
}
