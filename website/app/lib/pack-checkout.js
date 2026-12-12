'use strict';
/**
 * Cart checkout parameters (GT-C.8; single packs are core's buildPackCheckoutParams, GT-C.6). Pure: no network, no session reads.
 *
 * The Stripe session carries metadata.product='pack', metadata.sku (a catalog SKU id) and
 * metadata.account, which is exactly what account-entitlements-fulfilment.js reads on
 * checkout.session.completed. The account is an argument the ROUTE takes from the signed
 * customer session; it is never read from a request body. A missing or invalid account, or a
 * SKU that unlocks no pack, is refused here (fail closed) and never produces a session.
 * Only SKUs whose catalog sale mode is 'checkout' are sold here; 'contact' and 'waitlist' are refused with
 * the mode named (webhook fulfilment still grants any pack SKU a paid session names). Price, name and billing interval come from the one catalog (product-catalog.ts, Doctrine #4).
 */
const core = require('../../../src/core/account-entitlements');
const { REPO_AUDIT_TIERS } = require('./audit-credit-tier');
const { API_ERROR_COPY } = require('./api-error');
const store = require('./account-entitlements-store');

const { PACK_PRODUCT, normalizeAccountScope } = core;
function loadCatalog() { return require('./product-catalog.ts'); }
function packsForSku(id, catalog) { return core.packsForSku(id, catalog); }

/** A single pack or bundle: the one builder is core's (GT-C.6); this wrapper only defaults the catalog. */
function buildPackCheckoutParams({ skuId, account, baseUrl, catalog = loadCatalog() }) {
  return core.buildPackCheckoutParams({ skuId, account, baseUrl, catalog });
}

const MAX_CART_SKUS = 12;
/** Kinds a cart may hold: packs, bundles and suites (fulfilled as entitlements) and one-time audits. */
const CART_KINDS = new Set(['ma-pack', 'ma-bundle', 'pack-suite', 'audit']);

function refuse(status, code) { const error = API_ERROR_COPY[code]; return { ok: false, status, code, error, body: { error, code } }; }

/** Validate a cart's SKU ids against the catalog; the catalog is the only source of price and interval. */
function resolveCart(skus, catalog) {
  if (!Array.isArray(skus) || skus.length === 0) return refuse(400, 'cart_empty');
  if (skus.length > MAX_CART_SKUS) return refuse(400, 'cart_too_large');
  const items = [];
  const seen = new Set();
  for (const id of skus) {
    if (typeof id !== 'string' || !id) return refuse(400, 'cart_item_invalid');
    if (seen.has(id)) return refuse(400, 'cart_duplicate');
    seen.add(id);
    const s = catalog.ALL_SKUS.find((x) => x.id === id);
    if (!s || !CART_KINDS.has(s.kind)) return refuse(400, 'cart_item_invalid');
    if (s.kind === 'audit' && !REPO_AUDIT_TIERS.includes(s.checkoutTier)) return refuse(400, 'cart_sold_separately');
    if (s.sale !== 'checkout') return refuse(400, 'cart_not_self_serve');
    items.push(s);
  }
  const intervals = new Set(items.filter((s) => s.interval).map((s) => s.interval));
  if (intervals.size > 1) return refuse(400, 'cart_mixed_intervals');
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
  if (!scope) return refuse(401, 'sign_in_required');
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
  return { ok: true, scope, params: p.toString(), mode: recurring ? 'subscription' : 'payment', packs, skus: cart.items.map((s) => s.id) };
}

/**
 * Refuse selling a pack (recurring or one-time) the account already owns and has active: the same ownership rule and
 * code as the add-on route. One-time audits are meant to be repeatable and hold no pack, so they are never refused.
 * Fails closed (503) when ownership cannot be read. Returns a refusal or null.
 */
async function ownedRecurringRefusal({ skuIds, scope, sql, catalog = loadCatalog() }) {
  try {
    for (const id of skuIds) {
      const s = catalog.ALL_SKUS.find((x) => x.id === id);
      if (s && s.kind !== 'audit' && await store.ownsAllPacks(sql, scope, packsForSku(id, catalog) || [])) return refuse(409, 'pack_already_owned');
    }
    return null;
  } catch { /* error-ok: refused below, nothing is sold when ownership is unreadable */ return refuse(503, 'database_unavailable'); }
}

const SESSION_SECONDS = 1860; // Stripe needs expires_at at least 30 minutes ahead
const CLAIM_SECONDS = SESSION_SECONDS + 60; // a claim outlives its session, so a payable session always holds the claim

/**
 * One open checkout per (account, pack): two tabs cannot both create a session. The claim is one conditional upsert per
 * pack (a live claim blocks, an expired one is taken over); the route stamps the session's expires_at so it cannot
 * outlive the claim, and releases the claim when no session was made. Fails closed (503) when Postgres cannot be read.
 * @returns {Promise<{ refusal?: object, expiresAt?: number, release: () => Promise<void> }>}
 */
async function claimPackCheckout({ skuIds, scope, sql, catalog = loadCatalog() }) {
  const packs = [...new Set(skuIds.flatMap((id) => packsForSku(id, catalog) || []))];
  const held = [];
  const release = async () => { for (const p of held.splice(0)) await sql`DELETE FROM account_checkout_claims WHERE account_scope = ${scope} AND pack_id = ${p}`.catch(() => {}); };
  try {
    for (const p of packs) {
      const rows = await sql`INSERT INTO account_checkout_claims AS c (account_scope, pack_id, expires_at) VALUES (${scope}, ${p}, NOW() + ${CLAIM_SECONDS} * INTERVAL '1 second')
        ON CONFLICT (account_scope, pack_id) DO UPDATE SET expires_at = EXCLUDED.expires_at WHERE c.expires_at < NOW() RETURNING pack_id`;
      if (rows.length !== 1) { await release(); return { refusal: refuse(409, 'checkout_in_progress'), release }; }
      held.push(p);
    }
  } catch { /* error-ok: refused below, nothing is sold when the claim cannot be taken */ await release(); return { refusal: refuse(503, 'database_unavailable'), release }; }
  return { expiresAt: packs.length ? Math.floor(Date.now() / 1000) + SESSION_SECONDS : undefined, release };
}

module.exports = { claimPackCheckout, ownedRecurringRefusal, buildPackCheckoutParams, buildCartCheckoutParams, resolveCart, MAX_CART_SKUS, CART_KINDS_LIST: [...CART_KINDS] };
