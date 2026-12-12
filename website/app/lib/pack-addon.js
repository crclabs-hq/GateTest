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
 * Idempotency-Key and is preceded by a re-read of the subscription's items (no double billing). Stripe replays a key's
 * saved answer, a decline included, for 24 h, so the key carries a generation (account_addon_attempts, Postgres) that
 * moves only after a DEFINITE failure (a 4xx answer other than 409/429): duplicates, timeouts and 5xx keep the key. The proration is invoiced
 * at once (always_invoice + error_if_incomplete): a declined payment creates nothing and grants nothing. Never throws.
 */
const crypto = require('node:crypto');
const store = require('./account-entitlements-store');
const { API_ERROR_COPY } = require('./api-error');
const { fulfilPackCheckout, packsForSku, PACK_PRODUCT } = require('./account-entitlements-fulfilment');

function loadCatalog() { return require('./product-catalog.ts'); }
/** Did Stripe definitely refuse (nothing was or will be created)? A 4xx other than 409/429, or a card or invalid-request error body; a timeout, 409, 429, 5xx or a bare error is unknown: keep the key. */
function isDefiniteFailure(e) {
  if (!e) return false;
  if (typeof e.status === 'number') return e.status >= 400 && e.status < 500 && e.status !== 409 && e.status !== 429;
  return e.type === 'card_error' || e.type === 'invalid_request_error';
}
const attemptRow = (sql, scope, sku, sub) => sql`SELECT generation FROM account_addon_attempts WHERE account_scope = ${scope} AND sku = ${sku} AND subscription_id = ${sub}`;
/** Move the generation on once per failed generation (compare-and-set), however many duplicates saw the same failure. */
const bumpAttempt = (sql, scope, sku, sub, gen) => sql`INSERT INTO account_addon_attempts AS t (account_scope, sku, subscription_id, generation) VALUES (${scope}, ${sku}, ${sub}, ${gen + 1})
  ON CONFLICT (account_scope, sku, subscription_id) DO UPDATE SET generation = ${gen + 1} WHERE t.generation = ${gen}`;
const out = (status, body) => ({ status, body });
const refuse = (status, code) => out(status, { error: API_ERROR_COPY[code], code });

/**
 * @param {{ sku: unknown, account: unknown, customerEmail?: unknown, subscriptionId?: unknown, sql: Function, stripeRequest: Function, catalog?: object, env?: object, log?: Pick<Console,'error'> }} a
 */
async function addPackToSubscription({ sku, account, customerEmail, subscriptionId, sql, stripeRequest, catalog = loadCatalog(), env = process.env, log = console }) {
  const scope = store.normalizeAccountScope(typeof account === 'string' ? account : '');
  const email = store.normalizeEmail(customerEmail);
  if (!scope || !email) return refuse(401, 'sign_in_required');
  const s = catalog.ALL_SKUS.find((x) => x.id === sku);
  const packs = typeof sku === 'string' ? packsForSku(sku, catalog) : null;
  if (!s || !packs || !packs.length) return refuse(400, 'cart_item_invalid');
  if (s.sale !== 'checkout') return refuse(400, 'cart_not_self_serve');
  if (!s.interval) return refuse(400, 'cart_item_invalid');
  if (!s.stripeLookupKey) return refuse(502, 'pack_unavailable');
  try {
    const owned = await store.listOwnedActiveSubscriptions(sql, scope, email);
    if (!owned.length) return refuse(404, 'addon_no_subscription');
    if (subscriptionId !== undefined && !owned.includes(subscriptionId)) return refuse(403, 'addon_foreign_subscription');
    if (await store.ownsAllPacks(sql, scope, packs)) return refuse(409, 'pack_already_owned');
    const target = subscriptionId === undefined ? owned[0] : subscriptionId;
    const found = await stripeRequest('GET', `/v1/prices?${new URLSearchParams({ 'lookup_keys[0]': s.stripeLookupKey, active: 'true', limit: '1' })}`);
    const price = found && Array.isArray(found.data) ? found.data[0] : null;
    if (!price || price.unit_amount !== s.priceCents || !price.recurring || price.recurring.interval !== s.interval) {
      return refuse(502, 'pack_unavailable');
    }
    // Only a live subscription takes an add-on; a past_due, unpaid or paused one is refused before any Stripe write.
    const sub = await stripeRequest('GET', `/v1/subscriptions/${encodeURIComponent(target)}`);
    if (!sub || (sub.status !== 'active' && sub.status !== 'trialing')) return refuse(409, 'addon_subscription_inactive');
    // Re-read the subscription's items first: a retry after a failed grant (or a racing request that already
    // created the item) finds it here and grants on it, so the customer is never billed twice for one add-on.
    const listItems = async () => { const r = await stripeRequest('GET', `/v1/subscription_items?${new URLSearchParams({ subscription: target, limit: '100' })}`); return r && Array.isArray(r.data) ? r.data : []; };
    const gen = Number((await attemptRow(sql, scope, s.id, target))[0]?.generation) || 0;
    const rev = await store.revocationEpoch(sql, scope, packs, target);
    const revokedSessions = new Set(rev.revokedSessions);
    const isRevoked = (i) => Boolean(i && revokedSessions.has(`addon_${i.id}`));
    const baseKey = `addon-${crypto.createHash('sha256').update(`${scope}|${s.id}|${target}|${gen}|r${rev.epoch}`).digest('hex').slice(0, 40)}`;
    // Invoiced at once and refused (402, nothing created) when the payment fails, so a pack is granted only after the money is collected.
    const create = (salt) => stripeRequest('POST', '/v1/subscription_items', new URLSearchParams({
      subscription: target, price: price.id, quantity: '1', proration_behavior: 'always_invoice', payment_behavior: 'error_if_incomplete',
      'metadata[product]': PACK_PRODUCT, 'metadata[sku]': s.id, 'metadata[account]': scope,
    }).toString(), { idempotencyKey: baseKey + salt });
    let item = (await listItems()).find((i) => i && i.price && i.price.id === price.id && !isRevoked(i)) || null;
    // Stripe replays a key's saved answer for 24 h, even for an item removed since: grant only on an item the subscription still holds
    // and whose entitlement was not revoked, else create once more under a key salted with the stale id.
    for (let salt = ''; !item;) {
      let made;
      try { made = await create(salt); } catch (err) { if (isDefiniteFailure(err)) await bumpAttempt(sql, scope, s.id, target, gen); throw err; }
      if (made && made.error && isDefiniteFailure(made.error)) await bumpAttempt(sql, scope, s.id, target, gen);
      if (!made || typeof made.id !== 'string') break;
      if (!isRevoked(made) && (await listItems()).some((i) => i && i.id === made.id)) item = made;
      else if (salt) break; else salt = `-${made.id}`;
    }
    if (!item || typeof item.id !== 'string') return refuse(502, 'addon_failed');
    const done = await fulfilPackCheckout({ session: { id: `addon_${item.id}`, subscription: target, customer: typeof sub.customer === 'string' ? sub.customer : null, customer_email: email, metadata: { product: PACK_PRODUCT, sku: s.id, account: scope } }, sql, env, catalog, log });
    if (done.status !== 200 || !Array.isArray(done.body.granted) || done.body.granted.length < packs.length) {
      return refuse(done.status === 200 ? 502 : done.status, 'addon_failed');
    }
    return out(200, { added: s.id, subscriptionItem: item.id, granted: done.body.granted, prorated: true, invoiced: true });
  } catch (err) {
    log.error('[pack-addon] failed', { error: err instanceof Error ? err.message : 'unknown' });
    return refuse(502, 'addon_failed');
  }
}

module.exports = { addPackToSubscription, isDefiniteFailure };
