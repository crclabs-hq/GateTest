'use strict';
// GT-C.4: Stripe Sandbox catalog sync. Injected fake Stripe; nothing touches the network or a real key.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { run, TAX_CODE } = require('../scripts/stripe/sandbox-catalog-sync.js');

const catalog = { ALL_SKUS: [
  { id: 'quick', name: 'Quick Scan', kind: 'audit', priceCents: 4900, interval: null, stripeLookupKey: 'gt_quick' },
  { id: 'mcp', name: 'MCP', kind: 'addon-subscription', priceCents: 2900, interval: 'month', stripeLookupKey: 'gt_mcp' },
  { id: 'contact-only', name: 'No key', kind: 'audit', priceCents: 100, interval: null },
] };

function fakeStripe(seed = {}) {
  const st = { products: seed.products || [], prices: seed.prices || [], n: 0, calls: [], writes: 0 };
  const fetchImpl = async (url, init) => {
    st.calls.push({ url, key: init.headers.Authorization });
    const u = new URL(url);
    const body = new URLSearchParams(init.body || '');
    const reply = (j) => ({ ok: true, status: 200, json: async () => ({ livemode: false, ...j }) });
    if (init.method === 'GET') return reply({ data: u.pathname === '/v1/products' ? st.products.filter((x) => x.active) : st.prices.filter((x) => x.active), has_more: false });
    st.writes++;
    const m = u.pathname.match(/^\/v1\/(products|prices)(?:\/(.+))?$/);
    const coll = st[m[1]];
    if (m[2]) { const o = coll.find((x) => x.id === m[2]); if (body.has('active')) o.active = body.get('active') === 'true'; if (body.has('name')) { o.name = body.get('name'); o.tax_code = body.get('tax_code'); o.metadata = { gatetest_sku: body.get('metadata[gatetest_sku]'), gatetest_kind: body.get('metadata[gatetest_kind]') }; } return reply(o); }
    const id = `${m[1]}_${++st.n}`;
    if (m[1] === 'products') coll.push({ id, active: true, name: body.get('name'), tax_code: body.get('tax_code'), metadata: { gatetest_sku: body.get('metadata[gatetest_sku]'), gatetest_kind: body.get('metadata[gatetest_kind]') } });
    else {
      const key = body.get('lookup_key');
      st.prices.filter((x) => x.lookup_key === key).forEach((x) => { x.lookup_key = null; });
      coll.push({ id, active: true, product: body.get('product'), unit_amount: Number(body.get('unit_amount')), currency: body.get('currency'), tax_behavior: body.get('tax_behavior'), lookup_key: key, recurring: body.get('recurring[interval]') ? { interval: body.get('recurring[interval]') } : null });
    }
    return reply(coll[coll.length - 1]);
  };
  return { st, fetchImpl };
}
const env = { STRIPE_SECRET_KEY: 'sk_test_fake123' };
const go = (f, extra = {}) => run({ env, fetchImpl: f.fetchImpl, argv: [], log: () => {}, catalog, ...extra });

test('first run creates products and prices, second run makes zero changes', async () => {
  const f = fakeStripe();
  const r1 = await go(f);
  assert.equal(r1.code, 0);
  assert.equal(r1.changes, 4);
  assert.equal(f.st.products.length, 2);
  assert.ok(f.st.products.every((p) => p.tax_code === TAX_CODE));
  assert.ok(f.st.prices.every((p) => p.tax_behavior === 'exclusive'));
  const writes = f.st.writes;
  const r2 = await go(f);
  assert.equal(r2.changes, 0);
  assert.equal(f.st.writes, writes);
});

test('a live key is refused with exit 2 and no request is made (control: test key proceeds)', async () => {
  for (const key of ['sk_live_abc', 'rk_live_abc', 'pk_test_abc', '']) {
    const f = fakeStripe();
    const r = await go(f, { env: { STRIPE_SECRET_KEY: key } });
    assert.equal(r.code, 2, key);
    assert.equal(f.st.calls.length, 0);
  }
  assert.equal((await go(fakeStripe())).code, 0);
});

test('a livemode:true response aborts the run', async () => {
  const bad = async () => ({ ok: true, status: 200, json: async () => ({ livemode: true, data: [], has_more: false }) });
  assert.equal((await run({ env, fetchImpl: bad, argv: [], log: () => {}, catalog })).code, 2);
});

test('a stray product is archived; managed ones are kept', async () => {
  const f = fakeStripe({ products: [{ id: 'prod_stray', active: true, name: 'Old', metadata: {} }] });
  await go(f);
  assert.equal(f.st.products.find((p) => p.id === 'prod_stray').active, false);
  assert.equal(f.st.products.filter((p) => p.active).length, 2);
  assert.equal((await go(f)).changes, 0);
});

test('a changed catalog price creates a new price, moves the key, archives the old one', async () => {
  const f = fakeStripe();
  await go(f);
  const changed = { ALL_SKUS: [{ ...catalog.ALL_SKUS[0], priceCents: 5900 }, catalog.ALL_SKUS[1]] };
  const r = await go(f, { catalog: changed });
  assert.equal(r.changes, 1);
  const active = f.st.prices.filter((p) => p.active && p.lookup_key === 'gt_quick');
  assert.equal(active.length, 1);
  assert.equal(active[0].unit_amount, 5900);
});

test('dry run prints the plan and writes nothing', async () => {
  const f = fakeStripe();
  const lines = [];
  const r = await run({ env, fetchImpl: f.fetchImpl, argv: ['--dry-run'], log: (l) => lines.push(l), catalog });
  assert.equal(r.code, 0);
  assert.equal(f.st.writes, 0);
  assert.ok(lines.some((l) => l.startsWith('PLAN: create_product quick')));
});

test('the real catalog loads and every keyed SKU plans cleanly', async () => {
  const f = fakeStripe();
  const r = await run({ env, fetchImpl: f.fetchImpl, argv: ['--dry-run'], log: () => {} });
  assert.equal(r.code, 0);
  assert.ok(r.changes >= 30);
});

test('a livemode:true object inside a list response aborts (list has no top-level livemode)', async () => {
  const bad = async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: 'prod_x', livemode: true, metadata: {} }], has_more: false }) });
  assert.equal((await run({ env, fetchImpl: bad, argv: [], log: () => {}, catalog })).code, 2);
  const ok = async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: 'prod_x', livemode: false, metadata: {} }], has_more: false }) });
  assert.equal((await run({ env, fetchImpl: ok, argv: ['--dry-run'], log: () => {}, catalog })).code, 0);
});

test('a drifted product (name/kind) is updated in place; control: second run is clean', async () => {
  const f = fakeStripe();
  await go(f);
  f.st.products.find((p) => p.metadata.gatetest_sku === 'quick').name = 'Old name';
  const lines = [];
  const r = await go(f, { log: (l) => lines.push(l) });
  assert.equal(r.changes, 1);
  assert.ok(lines.some((l) => l.startsWith('APPLY: update_product quick')));
  assert.equal(f.st.products.find((p) => p.metadata.gatetest_sku === 'quick').name, 'Quick Scan');
  assert.equal((await go(f)).changes, 0);
});
