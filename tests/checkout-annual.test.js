const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const lib = path.resolve(__dirname, '..', 'website', 'app', 'lib');
let annual, catalog;
try {
  annual = require(path.join(lib, 'checkout-annual.js'));
  catalog = require(path.join(lib, 'product-catalog.ts'));
} catch (err) {
  // Only a runtime without type stripping may skip; a broken module must fail.
  if (process.features.typescript || err.code !== 'ERR_UNKNOWN_FILE_EXTENSION' && !(err instanceof SyntaxError)) throw err;
  test('checkout-annual skipped: runtime cannot require .ts (needs Node >= 22.18)', { skip: true }, () => {});
}
if (annual) {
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

  const base = 'https://example.test';
  const repoUrl = 'https://github.com/acme/app';
  const build = (a) => annual.buildTaxAwareCheckoutParams({ baseUrl: base, repoUrl, ...a });

  test('subscription params carry tax, tax-id and annual price', () => {
    const r = build({ skuId: 'continuous', annual: true, customerId: 'cus_1' });
    assert.strictEqual(r.ok, true);
    const f = r.params;
    assert.strictEqual(f.get('mode'), 'subscription');
    assert.strictEqual(f.get('line_items[0][price_data][unit_amount]'), String(catalog.sku('continuous').priceCents * 10));
    assert.strictEqual(f.get('line_items[0][price_data][recurring][interval]'), 'year');
    assert.strictEqual(f.get('line_items[0][price_data][product_data][tax_code]'), catalog.STRIPE_TAX_CODE);
    assert.strictEqual(f.get('automatic_tax[enabled]'), 'true');
    assert.strictEqual(f.get('tax_id_collection[enabled]'), 'true');
    assert.strictEqual(f.get('customer_update[name]'), 'auto');
    assert.strictEqual(f.get('customer_update[address]'), 'auto');
    assert.strictEqual(f.get('invoice_creation[enabled]'), null, 'subscriptions invoice natively');
  });

  test('one-time params enable invoice_creation; no customer asks for a billing address', () => {
    const f = build({ skuId: 'quick' }).params;
    assert.strictEqual(f.get('mode'), 'payment');
    assert.strictEqual(f.get('invoice_creation[enabled]'), 'true');
    assert.strictEqual(f.get('billing_address_collection'), 'required');
    assert.strictEqual(f.get('customer_update[name]'), null);
    assert.strictEqual(f.get('automatic_tax[enabled]'), 'true');
    assert.strictEqual(f.get('line_items[0][price_data][product_data][tax_code]'), catalog.STRIPE_TAX_CODE);
  });

  test('metadata the paid scan reads is on the session and on the payment or subscription', () => {
    for (const [skuId, inner] of [['quick', 'payment_intent_data'], ['continuous', 'subscription_data']]) {
      const f = build({ skuId }).params;
      for (const at of ['metadata', `${inner}[metadata]`]) {
        assert.strictEqual(f.get(`${at}[tier]`), skuId);
        assert.strictEqual(f.get(`${at}[repo_url]`), repoUrl);
      }
      assert.strictEqual(f.get('line_items[0][price_data][tax_behavior]'), 'exclusive');
    }
  });

  test('a sale that could not be delivered is refused; MCP needs no repository (control)', () => {
    for (const bad of [undefined, '', 'https://x/y', 'https://github.com/acme', 'https://github.com.evil.test/a/b']) {
      assert.strictEqual(build({ skuId: 'full', repoUrl: bad }).status, 400, String(bad));
    }
    assert.strictEqual(build({ skuId: 'web_scan' }).status, 400, 'no target_url support');
    const noSlop = build({ skuId: 'no-slop-gate', repoUrl: undefined });
    assert.strictEqual(noSlop.ok, false);
    assert.strictEqual(noSlop.status, 400);
    assert.match(noSlop.error, /no-slop-gate-checkout\.js/);
    assert.strictEqual(build({ skuId: 'no-slop-gate', annual: true, repoUrl: undefined }).status, 400);
    const mcp = build({ skuId: 'mcp', repoUrl: undefined });
    assert.strictEqual(mcp.ok, true);
    assert.strictEqual(mcp.params.get('metadata[tier]'), 'mcp');
    assert.strictEqual(mcp.params.get('subscription_data[metadata][tier]'), 'mcp');
  });

  test('unsellable inputs are refused (control pair)', () => {
    assert.strictEqual(build({ skuId: 'nope' }).status, 400);
    assert.strictEqual(build({ skuId: 'quick', annual: true }).status, 400);
    assert.strictEqual(build({ skuId: 'starter' }).status, 400, 'waitlist SKU');
    for (const badInput of [null, undefined, [], 'continuous']) {
      const r = annual.buildTaxAwareCheckoutParams(badInput);
      assert.strictEqual(r.ok, false, String(badInput));
      assert.strictEqual(r.status, 400, String(badInput));
    }
    for (const badBase of [undefined, '', 'javascript:alert(1)', 'https://example.test/', 'https://example.test/path', 'https://example.test?q=1', 'https://example.test#frag', 'https://user@example.test', 'ftp://example.test']) {
      const r = build({ skuId: 'quick', baseUrl: badBase });
      assert.strictEqual(r.ok, false, String(badBase));
      assert.strictEqual(r.status, 400, String(badBase));
    }
    assert.strictEqual(build({ skuId: 'quick', baseUrl: 'http://localhost:3000' }).ok, true);
  });

  test('the module is pure: it never creates a Checkout Session itself', () => {
    const src = require('fs').readFileSync(path.join(lib, 'checkout-annual.js'), 'utf8');
    assert.doesNotMatch(src, /fetch|\/v1\/checkout\/sessions/);
  });
}
