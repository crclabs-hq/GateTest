#!/usr/bin/env node
'use strict';
/**
 * GT-C.4: sync the one product catalog (website/app/lib/product-catalog.ts) into Stripe SANDBOX.
 * Idempotent: products and prices are matched by metadata.gatetest_sku and price lookup_key, so a
 * second run changes nothing. Fails closed: any key that is not sk_test_/rk_test_ is refused before
 * a single request is made, and a response that says livemode:true aborts the run.
 * Plain fetch against the REST API (no `stripe` package). The key comes from STRIPE_SECRET_KEY only.
 * Usage: STRIPE_SECRET_KEY=sk_test_... node scripts/stripe/sandbox-catalog-sync.js [--dry-run]
 * Exit: 0 in sync / applied, 1 API failure, 2 refused or missing key.
 */

const path = require('path');
const crypto = require('crypto');

const API = 'https://api.stripe.com';
const TEST_KEY = /^(sk|rk)_test_[A-Za-z0-9_]+$/;

class RefusedKey extends Error {}

function checkKey(key) {
  if (!key) throw new RefusedKey('STRIPE_SECRET_KEY is not set: nothing was checked');
  if (/^(sk|rk)_live_/.test(key)) throw new RefusedKey('refusing a live Stripe key: this script only touches Sandbox');
  if (!TEST_KEY.test(key)) throw new RefusedKey('refusing a key that is not an sk_test_/rk_test_ Sandbox key');
}

function loadCatalog() {
  return require(path.join(__dirname, '..', '..', 'website', 'app', 'lib', 'product-catalog.ts'));
}
const TAX_CODE = loadCatalog().STRIPE_TAX_CODE;

function form(params) {
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) out.append(k, String(v));
  return out.toString();
}

function client(key, fetchImpl) {
  async function call(method, route, params = {}, idem) {
    const isGet = method === 'GET';
    const body = form(params);
    const headers = { Authorization: `Bearer ${key}` };
    if (!isGet) headers['Content-Type'] = 'application/x-www-form-urlencoded';
    if (idem) headers['Idempotency-Key'] = idem;
    const res = await fetchImpl(`${API}${route}${isGet && body ? `?${body}` : ''}`, { method, headers, body: isGet ? undefined : body });
    const json = await res.json();
    if (!res.ok) throw new Error(`Stripe ${method} ${route} failed: ${json && json.error ? json.error.message : res.status}`);
    const live = (o) => o && o.livemode === true;
    if (live(json) || (json && Array.isArray(json.data) && json.data.some(live))) {
      throw new RefusedKey(`Stripe answered livemode:true on ${route}: aborting`);
    }
    return json;
  }
  async function list(route, params) {
    const all = [];
    let after;
    for (let page = 0; page < 50; page++) {
      const r = await call('GET', route, { ...params, limit: 100, starting_after: after });
      all.push(...r.data);
      if (!r.has_more || r.data.length === 0) return all;
      after = r.data[r.data.length - 1].id;
    }
    throw new Error(`Stripe list ${route} exceeded 50 pages`);
  }
  return { call, list };
}

const wantProduct = (s) => ({
  name: s.name, tax_code: TAX_CODE, 'metadata[gatetest_sku]': s.id, 'metadata[gatetest_kind]': s.kind,
});

function priceMatches(p, s) {
  const interval = p.recurring ? p.recurring.interval : null;
  return p.unit_amount === s.priceCents && p.currency === 'usd' && p.tax_behavior === 'exclusive' && interval === s.interval;
}

/** Pure: current Stripe state + catalog -> ordered list of actions. */
function buildPlan(skus, products, prices) {
  const bySku = new Map(products.filter((p) => p.metadata && p.metadata.gatetest_sku).map((p) => [p.metadata.gatetest_sku, p]));
  const byKey = new Map(prices.filter((p) => p.lookup_key).map((p) => [p.lookup_key, p]));
  const ids = new Set(skus.map((s) => s.id));
  const actions = [];
  for (const s of skus.filter((x) => x.stripeLookupKey)) {
    const prod = bySku.get(s.id);
    if (!prod) actions.push({ type: 'create_product', sku: s });
    else {
      const w = wantProduct(s);
      const drift = prod.name !== w.name || prod.tax_code !== TAX_CODE || (prod.metadata || {}).gatetest_kind !== s.kind;
      if (drift) actions.push({ type: 'update_product', sku: s, product: prod.id });
    }
    const price = byKey.get(s.stripeLookupKey);
    const sameProduct = price && prod && (price.product === prod.id);
    if (!price || !prod || !sameProduct || !priceMatches(price, s)) actions.push({ type: 'create_price', sku: s, replaces: price ? price.id : null });
  }
  for (const p of products) {
    if (!(p.metadata && ids.has(p.metadata.gatetest_sku))) actions.push({ type: 'archive_product', product: p.id, name: p.name });
  }
  return actions;
}

/**
 * KI 264: Stripe replays a keyed response for 24 h, so a key that depends only on the catalog entry
 * returns the cached (now archived) object after a dashboard archive or edit. The epoch is the
 * sorted ids of the archived objects observed for that sku: an archive adds an id and so yields a
 * fresh key, while a retry with unchanged observed state keeps the same key and still dedupes.
 */
function epochOf(archived, skuId) {
  const ids = archived.filter((o) => o.metadata && o.metadata.gatetest_sku === skuId).map((o) => o.id).sort();
  return ids.length ? crypto.createHash('sha256').update(ids.join(',')).digest('hex').slice(0, 12) : '0';
}

async function apply(api, actions, products, archived = { products: [], prices: [] }) {
  const created = new Map();
  const productOf = (s) => created.get(s.id) || (products.find((p) => p.metadata && p.metadata.gatetest_sku === s.id) || {}).id;
  for (const a of actions) {
    if (a.type === 'create_product') {
      const p = await api.call('POST', '/v1/products', wantProduct(a.sku), `gt-c4-product-${a.sku.id}-${epochOf(archived.products, a.sku.id)}`);
      created.set(a.sku.id, p.id);
    } else if (a.type === 'update_product') {
      await api.call('POST', `/v1/products/${a.product}`, wantProduct(a.sku));
    }
  }
  for (const a of actions) {
    if (a.type === 'create_price') {
      const s = a.sku;
      await api.call('POST', '/v1/prices', {
        product: productOf(s), currency: 'usd', unit_amount: s.priceCents, tax_behavior: 'exclusive',
        lookup_key: s.stripeLookupKey, transfer_lookup_key: a.replaces ? 'true' : undefined,
        'recurring[interval]': s.interval || undefined, 'metadata[gatetest_sku]': s.id,
      }, `gt-c4-price-${s.id}-${s.priceCents}-${s.interval || 'once'}-${a.replaces || 'new'}-${productOf(s)}-${epochOf(archived.prices, s.id)}`);
      if (a.replaces) await api.call('POST', `/v1/prices/${a.replaces}`, { active: 'false' });
    } else if (a.type === 'archive_product') {
      await api.call('POST', `/v1/products/${a.product}`, { active: 'false' });
    }
  }
}

const describe = (a) => a.type === 'archive_product' ? `archive_product ${a.name} (${a.product})` : `${a.type} ${a.sku.id}`;

async function run({ env = process.env, fetchImpl = globalThis.fetch, argv = process.argv.slice(2), log = console.log, catalog } = {}) {
  const dry = argv.includes('--dry-run');
  try {
    checkKey(env.STRIPE_SECRET_KEY);
    const skus = (catalog || loadCatalog()).ALL_SKUS;
    const api = client(env.STRIPE_SECRET_KEY, fetchImpl);
    const products = await api.list('/v1/products', { active: 'true' });
    const prices = await api.list('/v1/prices', { active: 'true' });
    const archived = { products: await api.list('/v1/products', { active: 'false' }), prices: await api.list('/v1/prices', { active: 'false' }) };
    const actions = buildPlan(skus, products, prices);
    for (const a of actions) log(`${dry ? 'PLAN' : 'APPLY'}: ${describe(a)}`);
    if (!dry) await apply(api, actions, products, archived);
    log(`${dry ? 'DRY RUN' : 'SYNCED'}: ${actions.length} change(s) against Stripe Sandbox`);
    return { code: 0, changes: actions.length };
  } catch (e) {
    log(`ERROR: ${e.message}`);
    return { code: e instanceof RefusedKey ? 2 : 1, changes: 0 };
  }
}

if (require.main === module) run().then((r) => process.exit(r.code));

module.exports = { run, buildPlan, checkKey, epochOf, TAX_CODE };
