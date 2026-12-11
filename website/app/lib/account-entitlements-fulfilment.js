'use strict';
/**
 * Pack and bundle fulfilment (GT-C.6), called by the Stripe webhook on checkout.session.completed
 * when metadata.product is 'pack' (metadata.sku is a catalog SKU id, metadata.account the account),
 * and on customer.subscription.deleted for revocation. A bundle or suite expands to its pack id
 * list from the one catalog (product-catalog.ts, Doctrine #4). Returns { status, body }; never throws.
 */
const store = require('./account-entitlements-store');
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

/** @param {{ session: Record<string, any>, sql: Function, env?: Record<string,string|undefined>, catalog?: object, log?: Pick<Console,'error'> }} a */
async function fulfilPackCheckout({ session, sql, env = process.env, catalog, log = console }) {
  const meta = session.metadata || {};
  const account = store.normalizeAccountScope(String(meta.account || ''));
  if (!account) return { status: 200, body: { received: true, note: 'missing_account' } };
  const packs = packsForSku(String(meta.sku || ''), catalog);
  if (!packs || !packs.length) return { status: 200, body: { received: true, note: 'unknown_pack_sku' } };
  const subscriptionId = typeof session.subscription === 'string' && session.subscription ? session.subscription : null;
  const key = env[SIGNING_ENV];
  const granted = [];
  try {
    for (const packId of packs) {
      const licence = key ? issuePackLicence({ accountScope: account, packId, subscriptionId }, key) : null;
      await store.grantEntitlement(sql, { accountScope: account, packId, sourceSku: meta.sku, stripeSessionId: session.id, stripeSubscriptionId: subscriptionId, licence });
      granted.push(packId);
    }
  } catch (err) {
    log.error('[account-entitlements] grant failed', { error: err instanceof Error ? err.message : 'unknown' });
    return { status: 500, body: { error: 'entitlement_grant_failed' } };
  }
  return { status: 200, body: { received: true, product: PACK_PRODUCT, granted, licensed: Boolean(key) } };
}

async function revokePackSubscription({ subscriptionId, sql }) {
  return store.revokeBySubscription(sql, subscriptionId);
}

/** Webhook entry: { status, body } for a pack session, null for any other. Nothing is granted until the money has arrived. */
async function handlePackCheckout(session, sql) {
  if (!isPackSession(session)) return null;
  if (session.payment_status !== 'paid' && session.payment_status !== 'no_payment_required') return { status: 200, body: { received: true, note: 'awaiting_payment' } };
  return fulfilPackCheckout({ session, sql });
}

/** Webhook entry: true when revocation succeeded (or had nothing to revoke), false after a logged failure. */
async function revokeOnCancel(subscriptionId, sql, log = console) {
  try { await revokePackSubscription({ subscriptionId, sql }); return true; } catch (err) {
    log.error('[account-entitlements] revoke failed', { error: err instanceof Error ? err.message : 'unknown' });
    return false;
  }
}

module.exports = { handlePackCheckout, revokeOnCancel, PACK_PRODUCT, SIGNING_ENV, isPackSession, packsForSku, fulfilPackCheckout, revokePackSubscription };
