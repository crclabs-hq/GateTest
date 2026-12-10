'use strict';
/**
 * Add a recurring pack to an account's EXISTING pack subscription, prorated (GT-C.8).
 *
 * The account comes from the signed session (the route passes it in); the subscription is looked up
 * from account_entitlements by that account scope, never taken from the request: a subscription id in
 * the body is only accepted when it is one of the account's own. Price, interval and lookup key come
 * from the one catalog; the Stripe price found by lookup key must match the catalog amount and
 * interval or nothing is added (fail closed on drift). Fulfilment goes through the same entitlement
 * grant path as checkout, idempotent per (account, pack, add-on item). The create carries a deterministic
 * Idempotency-Key and is preceded by a re-read of the subscription's items (no double billing). Never throws.
 */
const crypto = require('node:crypto');
const store = require('./account-entitlements-store');
const { fulfilPackCheckout, packsForSku, PACK_PRODUCT } = require('./account-entitlements-fulfilment');

function loadCatalog() { return require('./product-catalog.ts'); }
const out = (status, body) => ({ status, body });

/**
 * @param {{ sku: unknown, account: unknown, subscriptionId?: unknown, sql: Function, stripeRequest: Function, catalog?: object, env?: object, log?: Pick<Console,'error'> }} a
 */
async function addPackToSubscription({ sku, account, subscriptionId, sql, stripeRequest, catalog = loadCatalog(), env = process.env, log = console }) {
  const scope = store.normalizeAccountScope(typeof account === 'string' ? account : '');
  if (!scope) return out(401, { error: 'Sign in to add a pack.' });
  const s = catalog.ALL_SKUS.find((x) => x.id === sku);
  const packs = typeof sku === 'string' ? packsForSku(sku, catalog) : null;
  if (!s || !packs || !packs.length) return out(400, { error: 'Unknown pack.' });
  if (s.sale !== 'checkout') return out(400, { error: `This pack is not sold through self-serve checkout (sale mode: ${s.sale}).` });
  if (!s.interval) return out(400, { error: 'Only monthly or yearly packs can be added to a subscription.' });
  if (!s.stripeLookupKey) return out(502, { error: 'This pack is not available to add right now. Please contact support.' });
  try {
    const owned = await store.listActiveSubscriptions(sql, scope);
    if (!owned.length) return out(404, { error: 'No active pack subscription on this account: use checkout.' });
    if (subscriptionId !== undefined && !owned.includes(subscriptionId)) return out(403, { error: 'That subscription does not belong to this account.' });
    const active = await store.listActivePacks(sql, scope);
    if (packs.every((p) => active.includes(p))) return out(409, { error: 'Your account already has this pack.' });
    const target = subscriptionId === undefined ? owned[0] : subscriptionId;
    const found = await stripeRequest('GET', `/v1/prices?${new URLSearchParams({ 'lookup_keys[0]': s.stripeLookupKey, active: 'true', limit: '1' })}`);
    const price = found && Array.isArray(found.data) ? found.data[0] : null;
    if (!price || price.unit_amount !== s.priceCents || !price.recurring || price.recurring.interval !== s.interval) {
      return out(502, { error: 'This pack is not available to add right now. Please contact support.' });
    }
    // Re-read the subscription's items first: a retry after a failed grant (or a racing request that already
    // created the item) finds it here and grants on it, so the customer is never billed twice for one add-on.
    const existing = await stripeRequest('GET', `/v1/subscription_items?${new URLSearchParams({ subscription: target, limit: '100' })}`);
    let item = existing && Array.isArray(existing.data) ? existing.data.find((i) => i && i.price && i.price.id === price.id) : null;
    if (!item) {
      const idempotencyKey = `addon-${crypto.createHash('sha256').update(`${scope}|${s.id}|${target}`).digest('hex').slice(0, 40)}`;
      item = await stripeRequest('POST', '/v1/subscription_items', new URLSearchParams({
        subscription: target, price: price.id, quantity: '1', proration_behavior: 'create_prorations',
        'metadata[product]': PACK_PRODUCT, 'metadata[sku]': s.id, 'metadata[account]': scope,
      }).toString(), { idempotencyKey });
    }
    if (!item || typeof item.id !== 'string') return out(502, { error: 'Adding the pack failed. Please try again or contact support.' });
    const done = await fulfilPackCheckout({ session: { id: `addon_${item.id}`, subscription: target, metadata: { product: PACK_PRODUCT, sku: s.id, account: scope } }, sql, env, catalog, log });
    return done.status === 200 ? out(200, { added: s.id, subscriptionItem: item.id, granted: done.body.granted, prorated: true }) : done;
  } catch (err) {
    log.error('[pack-addon] failed', { error: err instanceof Error ? err.message : 'unknown' });
    return out(502, { error: 'Adding the pack failed. Please try again or contact support.' });
  }
}

module.exports = { addPackToSubscription };
