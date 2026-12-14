'use strict';
/**
 * Pack and bundle fulfilment (GT-C.6), called by the Stripe webhook on checkout.session.completed
 * when metadata.product is 'pack' (metadata.sku is a catalog SKU id, metadata.account the account),
 * (revocation on cancel is core's, wired in stripe-webhook-events.js). A bundle or suite expands to its pack id
 * list from the one catalog (product-catalog.ts, Doctrine #4). Returns { status, body }; never throws.
 */
const core = require('../../../src/core/account-entitlements');
const creditStore = require('./account-audit-credits-store');
const { REPO_AUDIT_TIERS } = require('./audit-credit-tier');
const { issuePackLicence } = require('../../../src/core/pack-licence');

const { PACK_PRODUCT, ORG_PLAN_PRODUCT, SIGNING_ENV, isPackSession, isOrgPlanSession, revokeOnCancel, getActiveOrgPlan, checkCommitterCap } = core;
const store = core;

function loadCatalog() { return require('./product-catalog.ts'); }

/** Pack ids a SKU unlocks, from the catalog (the one rule is core's); null for a SKU that unlocks no pack. */
function packsForSku(skuId, catalog = loadCatalog()) { return core.packsForSku(skuId, catalog); }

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

/** Packs a one-time SKU in the session unlocks: they outlive the subscription, so cancelling it must not revoke them. */
function oneTimePacksOf(meta, catalog) {
  const ids = skuIdsOf(meta).filter((id) => { const k = catalog.ALL_SKUS.find((x) => x.id === id); return k && !k.interval; });
  return new Set(ids.flatMap((id) => packsForSku(id, catalog) || []));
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
  const cat = catalog || loadCatalog();
  const oneTime = oneTimePacksOf(meta, cat);
  const subscriptionId = typeof session.subscription === 'string' && session.subscription ? session.subscription : null;
  const customerId = typeof session.customer === 'string' && session.customer ? session.customer : null;
  const customerEmail = core.sessionCustomerEmail(session);
  const key = env[SIGNING_ENV];
  const granted = [];
  const revoked = [];
  const credited = [];
  try {
    for (const packId of packs || []) {
      const boundTo = oneTime.has(packId) ? null : subscriptionId; // a one-time pack in a mixed cart is not tied to the subscription
      const licence = key ? issuePackLicence({ accountScope: account, packId, subscriptionId: boundTo }, key) : null;
      const row = await store.grantEntitlement(sql, { accountScope: account, packId, sourceSku: String(meta.sku || meta.skus || ''), stripeSessionId: session.id, stripeSubscriptionId: boundTo, stripeCustomerId: customerId, customerEmail, licence });
      if (row && row.status === 'revoked') revoked.push(packId);
      else granted.push(packId);
    }
    for (const sku of auditSkus) {
      await creditStore.grantCredit(sql, { accountScope: account, sku, stripeSessionId: session.id });
      credited.push(sku);
    }
  } catch (err) {
    log.error('[account-entitlements] grant failed', { error: err instanceof Error ? err.message : 'unknown' });
    return { status: 500, body: { error: 'entitlement_grant_failed' } };
  }
  return { status: 200, body: { received: true, product: PACK_PRODUCT, granted, ...(revoked.length ? { revoked } : {}), credited, licensed: Boolean(key && granted.length) } };
}

/** Webhook entry: { status, body } for a pack session, null for any other session. */
async function handlePackCheckout(session, sql) {
  return isPackSession(session) ? fulfilPackCheckout({ session, sql }) : null;
}

/**
 * Webhook entry for a checkout session: null when it is neither a pack nor an org-plan session; otherwise { status, body }.
 * Fulfilment waits for the money: a delayed debit completes the session unpaid, and a one-time
 * (mode=payment) session needs payment_status "paid". Subscription sessions also check the lifecycle
 * ledger before and after write so an out-of-order or concurrent cancellation supersedes fulfilment.
 */
async function fulfilSession(session, sql, opts = {}) {
  const isOrg = isOrgPlanSession(session);
  if (!isOrg && !isPackSession(session)) return null;
  if (opts.eventType === 'checkout.session.async_payment_failed') {
    return { status: 200, body: { received: true, paymentFailed: true } };
  }
  const subId = session.mode === 'subscription' && typeof session.subscription === 'string' ? session.subscription : '';
  const completedAt = typeof opts.eventCreated === 'number' ? opts.eventCreated : Math.floor(Date.now() / 1000);
  const ledger = opts.ledger && typeof opts.ledger.lifecycleOf === 'function' ? opts.ledger : null;
  if (subId && ledger) {
    const known = await ledger.lifecycleOf(sql, subId);
    if (known && known.status === 'canceled' && known.lastEventAt >= completedAt) {
      return { status: 200, body: { received: true, note: 'superseded_by_cancellation' } };
    }
  }
  const settled = session.payment_status === 'paid' || (session.mode !== 'payment' && session.payment_status === 'no_payment_required');
  if (!settled) return { status: 200, body: { received: true, note: 'awaiting_payment' } };
  const result = isOrg
    ? await core.fulfilOrgPlanCheckout({ session, sql, catalog: loadCatalog })
    : await handlePackCheckout(session, sql);
  if (result && result.status === 200 && subId && ledger) {
    const known = await ledger.lifecycleOf(sql, subId);
    if (known && known.status === 'canceled' && known.lastEventAt >= completedAt) {
      await revokeOnCancel(subId, sql);
      return { status: 200, body: { received: true, note: 'superseded_by_cancellation' } };
    }
  }
  return result;
}

module.exports = {
  fulfilSession, handlePackCheckout, PACK_PRODUCT, ORG_PLAN_PRODUCT, SIGNING_ENV,
  isPackSession, isOrgPlanSession, revokeOnCancel, packsForSku, skuIdsOf,
  fulfilPackCheckout, fulfilOrgPlanCheckout: core.fulfilOrgPlanCheckout, getActiveOrgPlan, checkCommitterCap,
};
