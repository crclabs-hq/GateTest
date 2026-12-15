'use strict';
// KI 264 / GT-C.4: idempotency keys must change after an archive and stay stable on an unchanged re-run.
// Injected fake Stripe that replays a cached response per Idempotency-Key, like the real API (24 h).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { run, epochOf } = require('../scripts/stripe/sandbox-catalog-sync.js');

const catalog = { ALL_SKUS: [{ id: 'quick', name: 'Quick Scan', kind: 'audit', priceCents: 4900, interval: null, stripeLookupKey: 'gt_quick' }] };
const env = { STRIPE_SECRET_KEY: 'sk_test_fake123' };

function fakeStripe() {
  const st = { products: [], prices: [], n: 0, keys: [], cache: new Map(), failFirstPost: false };
  const fetchImpl = async (url, init) => {
    const u = new URL(url);
    const body = new URLSearchParams(init.body || '');
    const reply = (j, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => ({ livemode: false, ...j }) });
    const route = u.pathname.slice(4);
    if (init.method === 'GET') {
      const want = u.searchParams.get('active') === 'true';
      return reply({ data: st[route].filter((x) => x.active === want), has_more: false });
    }
    const idem = init.headers['Idempotency-Key'];
    if (idem) st.keys.push(idem);
    if (idem && st.cache.has(idem)) return reply(st.cache.get(idem));
    const m = u.pathname.match(/^\/v1\/(products|prices)(?:\/(.+))?$/);
    const coll = st[m[1]];
    if (m[2]) { const o = coll.find((x) => x.id === m[2]); if (body.has('active')) o.active = body.get('active') === 'true'; return reply(o); }
    const id = `${m[1]}_${++st.n}`;
    const o = m[1] === 'products'
      ? { id, active: true, name: body.get('name'), tax_code: body.get('tax_code'), metadata: { gatetest_sku: body.get('metadata[gatetest_sku]'), gatetest_kind: body.get('metadata[gatetest_kind]') } }
      : { id, active: true, product: body.get('product'), unit_amount: Number(body.get('unit_amount')), currency: 'usd', tax_behavior: 'exclusive', lookup_key: body.get('lookup_key'), recurring: null, metadata: { gatetest_sku: body.get('metadata[gatetest_sku]') } };
    coll.push(o);
    if (idem) st.cache.set(idem, o);
    return reply(o);
  };
  return { st, fetchImpl };
}
const go = (f) => run({ env, fetchImpl: f.fetchImpl, argv: [], log: () => {}, catalog });

test('re-run after a dashboard archive gets a fresh key and a real create (control: no archive reuses nothing)', async () => {
  const f = fakeStripe();
  await go(f);
  const firstKeys = [...f.st.keys];
  f.st.products[0].active = false;
  f.st.prices[0].active = false;
  const r = await go(f);
  assert.equal(r.code, 0);
  assert.equal(f.st.products.filter((p) => p.active).length, 1, 'a live product exists again');
  assert.equal(f.st.prices.filter((p) => p.active).length, 1, 'a live price exists again');
  const newKeys = f.st.keys.slice(firstKeys.length);
  assert.equal(newKeys.length, 2);
  for (const k of newKeys) assert.ok(!firstKeys.includes(k), `key ${k} must be fresh`);
});

test('unchanged observed state re-sends the same key, so a retry still dedupes', async () => {
  const f = fakeStripe();
  await go(f);
  // Simulate a lost response: the object exists in Stripe's cache but the run saw nothing.
  const created = f.st.products.length;
  f.st.products.length = 0; f.st.prices.length = 0;
  await go(f);
  const [p1, price1, p2, price2] = f.st.keys;
  assert.equal(p2, p1);
  assert.equal(price2, price1);
  assert.equal(created, 1);
});

test('epochOf: stable for same archived ids, different when one is added, ignores other skus', () => {
  const a = [{ id: 'p1', metadata: { gatetest_sku: 'quick' } }, { id: 'p9', metadata: { gatetest_sku: 'mcp' } }];
  assert.equal(epochOf(a, 'quick'), epochOf([a[0]], 'quick'));
  assert.notEqual(epochOf(a, 'quick'), epochOf([...a, { id: 'p2', metadata: { gatetest_sku: 'quick' } }], 'quick'));
  assert.equal(epochOf([], 'quick'), '0');
});
