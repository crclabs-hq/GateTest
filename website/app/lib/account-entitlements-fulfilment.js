'use strict';
/**
 * Pack and bundle fulfilment (GT-C.6), called by the Stripe webhook on checkout.session.completed
 * when metadata.product is 'pack' (metadata.sku is a catalog SKU id, metadata.account the account),
 * and on customer.subscription.deleted for revocation. A bundle or suite expands to its pack id
 * list from the one catalog (product-catalog.ts, Doctrine #4). Returns { status, body }; never throws.
 */
const store = require('./account-entitlements-store');
const creditStore = require('./account-audit-credits-store');
const { REPO_AUDIT_TIERS } = require('./audit-credit-tier');
const { issuePackLicence } = require('../../../src/core/pack-licence');

const PACK_PRODUCT = 'pack';
const SIGNING_ENV = 'PACK_LICENCE_SIGNING_KEY';

function loadCatalog() { return require('./product-catalog.ts'); }

function isPackSession(session) {
  const meta = session && session.metadata;
  return Boolean(meta && typeof meta === 'object' && meta.product === PACK_PRODUCT);
}

/** Pack ids a SKU unlocks, from the catalog; null for a SKU that unlocks no pack. */
function packsForSku(skuId, catalog = loadCatalog()) {
  const s = catalog.ALL_SKUS.find((x) => x.id === skuId);
  if (!s) return null;
  if (s.kind === 'ma-pack') return [s.id];
  if (s.kind === 'ma-bundle') return catalog.MA_PACKS.filter((x) => x.kind === 'ma-pack').map((x) => x.id);
  if (s.kind === 'pack-suite') return Object.keys(catalog.PACK_SUITE_OF).filter((p) => catalog.PACK_SUITE_OF[p] === s.suite);
  return null;
}

/** The SKU ids a session names: a cart's metadata.skus (comma list) or a single metadata.sku. */
function skuIdsOf(meta) {
  const list = typeof meta.skus === 'string' && meta.skus ? meta.skus.split(',') : [String(meta.sku || '')];
  return list.map((x) => x.trim()).filter(Boolean);
}

/** Every pack the session's SKUs unlock (bundles expanded, deduplicated); null when none unlocks a pack. */
function packsForSession(meta, catalog) {
  const ids = [...new Set(skuIdsOf(meta).flatMap((id) => packsForSku(id, catalog) || []))];
  return ids.length ? ids : null;
}

/** One-time audit SKUs in the session (each becomes one audit credit, GT-C.8). */
function auditSkusOf(meta, catalog = loadCatalog()) {
  if (typeof meta.skus !== 'string' || !meta.skus) return []; // only a cart (metadata.skus) sells audits
  return [...new Set(skuIdsOf(meta))].filter((id) => { const k = catalog.ALL_SKUS.find((x) => x.id === id) || {}; return k.kind === 'audit' && REPO_AUDIT_TIERS.includes(k.checkoutTier); });
}

/** @param {{ session: Record<string, any>, sql: Function, env?: Record<string,string|undefined>, catalog?: object, log?: Pick<Console,'error'> }} a */
async function fulfilPackCheckout({ session, sql, env = process.env, catalog, log = console }) {
  const meta = session.metadata || {};
  const account = store.normalizeAccountScope(String(meta.account || ''));
  if (!account) return { status: 200, body: { received: true, note: 'missing_account' } };
  const packs = packsForSession(meta, catalog);
  const auditSkus = auditSkusOf(meta, catalog);
  if ((!packs || !packs.length) && !auditSkus.length) return { status: 200, body: { received: true, note: 'unknown_pack_sku' } };
  const subscriptionId = typeof session.subscription === 'string' && session.subscription ? session.subscription : null;
  const key = env[SIGNING_ENV];
  const granted = [];
  const credited = [];
  try {
    for (const packId of packs || []) {
      const licence = key ? issuePackLicence({ accountScope: account, packId, subscriptionId }, key) : null;
      await store.grantEntitlement(sql, { accountScope: account, packId, sourceSku: String(meta.sku || meta.skus || ''), stripeSessionId: session.id, stripeSubscriptionId: subscriptionId, licence });
      granted.push(packId);
    }
    for (const sku of auditSkus) {
      await creditStore.grantCredit(sql, { accountScope: account, sku, stripeSessionId: session.id });
      credited.push(sku);
    }
  } catch (err) {
    log.error('[account-entitlements] grant failed', { error: err instanceof Error ? err.message : 'unknown' });
    return { status: 500, body: { error: 'entitlement_grant_failed' } };
  }
  return { status: 200, body: { received: true, product: PACK_PRODUCT, granted, credited, licensed: Boolean(key) } };
}

async function revokePackSubscription({ subscriptionId, sql }) {
  return store.revokeBySubscription(sql, subscriptionId);
}

/** Webhook entry: { status, body } for a pack session, null for any other session. */
async function handlePackCheckout(session, sql) {
  return isPackSession(session) ? fulfilPackCheckout({ session, sql }) : null;
}

/** Webhook entry: true when revocation succeeded (or had nothing to revoke), false after a logged failure. */
async function revokeOnCancel(subscriptionId, sql, log = console) {
  try { await revokePackSubscription({ subscriptionId, sql }); return true; } catch (err) {
    log.error('[account-entitlements] revoke failed', { error: err instanceof Error ? err.message : 'unknown' });
    return false;
  }
}

const RETRY_REVOKE = Object.freeze({ status: 500, body: { error: 'entitlement_revoke_failed' } });
const CANCEL_STATUSES_KEPT = ['active', 'trialing', 'past_due'];

/**
 * Webhook entry after the billing handler: for a handled, non-stale subscription event that ends the
 * subscription, revoke its packs (500 so Stripe retries on failure). Returns the response to send
 * (the billing one, or the retry), or null when the billing handler did not take the event.
 */
async function afterBilling(event, billing, sql) {
  if (!billing.handled) return null;
  const sub = (event.data && event.data.object) || {};
  const subId = typeof sub.id === 'string' ? sub.id : '';
  const ends = event.type === 'customer.subscription.deleted'
    || (event.type === 'customer.subscription.updated' && !CANCEL_STATUSES_KEPT.includes(sub.status));
  const stale = billing.body && billing.body.note === 'stale_lifecycle_event';
  if (billing.status === 200 && !stale && ends && subId && !(await revokeOnCancel(subId, sql))) return RETRY_REVOKE;
  return { status: billing.status, body: billing.body };
}

/**
 * Webhook entry for a checkout session: null when it is not a pack session; otherwise { status, body }.
 * Fulfilment waits for the money: a delayed debit completes the session unpaid, and a one-time
 * (mode=payment) session needs payment_status "paid".
 */
async function fulfilSession(session, sql) {
  if (!isPackSession(session)) return null;
  const settled = session.payment_status === 'paid' || (session.mode !== 'payment' && session.payment_status === 'no_payment_required');
  if (!settled) return { status: 200, body: { received: true, note: 'awaiting_payment' } };
  return handlePackCheckout(session, sql);
}

module.exports = { afterBilling, fulfilSession, handlePackCheckout, revokeOnCancel, PACK_PRODUCT, SIGNING_ENV, isPackSession, packsForSku, skuIdsOf, fulfilPackCheckout, revokePackSubscription };
