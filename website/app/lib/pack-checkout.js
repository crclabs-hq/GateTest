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

module.exports = { buildPackCheckoutParams };
