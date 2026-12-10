'use strict';
/**
 * Pack and bundle checkout parameters (GT-C.6). Pure: no network, no session reads.
 *
 * The Stripe session carries metadata.product='pack', metadata.sku (a catalog SKU id) and
 * metadata.account, which is exactly what account-entitlements-fulfilment.js reads on
 * checkout.session.completed. The account is an argument the ROUTE takes from the signed
 * customer session; it is never read from a request body. A missing or invalid account, or a
 * SKU that unlocks no pack, is refused here (fail closed) and never produces a session.
 * Only SKUs whose catalog sale mode is 'checkout' are sold here; 'contact' and 'waitlist' are refused with
 * the mode named (webhook fulfilment still grants any pack SKU a paid session names). Price, name and billing interval come from the one catalog (product-catalog.ts, Doctrine #4).
 */
const { PACK_PRODUCT, packsForSku } = require('./account-entitlements-fulfilment');
const { normalizeAccountScope } = require('./account-entitlements-store');
const { REPO_AUDIT_TIERS } = require('./audit-credit-tier');

function loadCatalog() { return require('./product-catalog.ts'); }

/**
 * @param {{ skuId: unknown, account: unknown, baseUrl: string, catalog?: object }} a
 * @returns {{ ok: true, params: string, mode: string, packs: string[] } | { ok: false, status: number, error: string }}
 */
function buildPackCheckoutParams({ skuId, account, baseUrl, catalog = loadCatalog() }) {
  const scope = normalizeAccountScope(typeof account === 'string' ? account : '');
  if (!scope) return { ok: false, status: 401, error: 'Sign in to buy a pack: the purchase is recorded against your account.' };
  const id = typeof skuId === 'string' ? skuId : '';
  const packs = packsForSku(id, catalog);
  const s = catalog.ALL_SKUS.find((x) => x.id === id);
  if (!s || !packs || !packs.length) return { ok: false, status: 400, error: 'Unknown pack or bundle.' };
  if (s.sale !== 'checkout') {
    return { ok: false, status: 400, error: `This pack is not sold through self-serve checkout (sale mode: ${s.sale}).` };
  }
  const recurring = Boolean(s.interval);
  const p = new URLSearchParams({
    mode: recurring ? 'subscription' : 'payment',
    'metadata[product]': PACK_PRODUCT,
    'metadata[sku]': s.id,
    'metadata[account]': scope,
    'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][unit_amount]': String(s.priceCents),
    'line_items[0][price_data][product_data][name]': `GateTest ${s.name}`,
    'line_items[0][quantity]': '1',
    success_url: `${baseUrl}/checkout/success?session_id={CHECKOUT_SESSION_ID}${recurring ? '&kind=subscription' : ''}`,
    cancel_url: `${baseUrl}/checkout/cancel`,
  });
  const carrier = recurring ? 'subscription_data' : 'payment_intent_data';
  for (const [k, v] of [['product', PACK_PRODUCT], ['sku', s.id], ['account', scope]]) p.set(`${carrier}[metadata][${k}]`, v);
  if (recurring) p.set('line_items[0][price_data][recurring][interval]', s.interval);
  return { ok: true, params: p.toString(), mode: recurring ? 'subscription' : 'payment', packs };
}

const MAX_CART_SKUS = 12;
/** Kinds a cart may hold: packs, bundles and suites (fulfilled as entitlements) and one-time audits. */
const CART_KINDS = new Set(['ma-pack', 'ma-bundle', 'pack-suite', 'audit']);

function refuse(status, error) { return { ok: false, status, error }; }

/** Validate a cart's SKU ids against the catalog; the catalog is the only source of price and interval. */
function resolveCart(skus, catalog) {
  if (!Array.isArray(skus) || skus.length === 0) return refuse(400, 'The cart is empty: add at least one item.');
  if (skus.length > MAX_CART_SKUS) return refuse(400, `The cart holds at most ${MAX_CART_SKUS} items.`);
  const items = [];
  const seen = new Set();
  for (const id of skus) {
    if (typeof id !== 'string' || !id) return refuse(400, 'Every cart item must be a SKU id.');
    if (seen.has(id)) return refuse(400, `Duplicate item in the cart: ${id}.`);
    seen.add(id);
    const s = catalog.ALL_SKUS.find((x) => x.id === id);
    if (!s || !CART_KINDS.has(s.kind)) return refuse(400, `Unknown or non-cart item: ${id}.`);
    if (s.kind === 'audit' && !REPO_AUDIT_TIERS.includes(s.checkoutTier)) return refuse(400, `${s.name} is sold separately: buy it from its own page, not in the cart.`);
    if (s.sale !== 'checkout') return refuse(400, `${s.name} is not sold through self-serve checkout (sale mode: ${s.sale}).`);
    items.push(s);
  }
  const intervals = new Set(items.filter((s) => s.interval).map((s) => s.interval));
  if (intervals.size > 1) return refuse(400, 'Monthly and yearly items cannot share one subscription: check out one billing interval at a time.');
  return { ok: true, items, interval: intervals.size ? [...intervals][0] : null };
}

/**
 * ONE Stripe Checkout Session for a cart (GT-C.8). Recurring items become subscription line items,
 * one-time items ride the first invoice of the same subscription; an all-one-time cart is mode=payment.
 * Only SKU ids come from the client; every price, name and interval is read from the catalog here.
 * @param {{ skus: unknown, account: unknown, baseUrl: string, catalog?: object }} a
 */
function buildCartCheckoutParams({ skus, account, baseUrl, catalog = loadCatalog() }) {
  const scope = normalizeAccountScope(typeof account === 'string' ? account : '');
  if (!scope) return refuse(401, 'Sign in to buy: the purchase is recorded against your account.');
  const cart = resolveCart(skus, catalog);
  if (!cart.ok) return cart;
  const recurring = Boolean(cart.interval);
  const ids = cart.items.map((s) => s.id).join(',');
  const p = new URLSearchParams({
    mode: recurring ? 'subscription' : 'payment',
    success_url: `${baseUrl}/checkout/success?session_id={CHECKOUT_SESSION_ID}${recurring ? '&kind=subscription' : ''}`,
    cancel_url: `${baseUrl}/checkout/cancel`,
  });
  const carrier = recurring ? 'subscription_data' : 'payment_intent_data';
  for (const [k, v] of [['product', PACK_PRODUCT], ['skus', ids], ['account', scope]]) {
    p.set(`metadata[${k}]`, v);
    p.set(`${carrier}[metadata][${k}]`, v);
  }
  cart.items.forEach((s, i) => {
    p.set(`line_items[${i}][price_data][currency]`, 'usd');
    p.set(`line_items[${i}][price_data][unit_amount]`, String(s.priceCents));
    p.set(`line_items[${i}][price_data][product_data][name]`, `GateTest ${s.name}`);
    p.set(`line_items[${i}][quantity]`, '1');
    if (s.interval) p.set(`line_items[${i}][price_data][recurring][interval]`, s.interval);
  });
  const packs = [...new Set(cart.items.flatMap((s) => packsForSku(s.id, catalog) || []))];
  return { ok: true, params: p.toString(), mode: recurring ? 'subscription' : 'payment', packs, skus: cart.items.map((s) => s.id) };
}

module.exports = { buildPackCheckoutParams, buildCartCheckoutParams, resolveCart, MAX_CART_SKUS, CART_KINDS_LIST: [...CART_KINDS] };
