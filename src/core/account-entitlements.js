'use strict';
/**
 * Account entitlements for packs and bundles (GT-C.6): the store (migration 0024), checkout
 * parameters, Stripe-webhook fulfilment and revocation. One module, pure of any website import:
 * the caller injects `sql` (tagged template), the catalog (website product-catalog.ts, the one
 * source of SKUs, Doctrine #4) and the Stripe transport. Every query is parameterised and scoped by
 * account_scope; no state lives in this process.
 */
const { issuePackLicence } = require('./pack-licence');

const PACK_PRODUCT = 'pack';
const SIGNING_ENV = 'PACK_LICENCE_SIGNING_KEY';
const SCOPE_PATTERN = /^[a-z0-9][a-z0-9._/-]{0,199}$/;
const EMAIL_SCOPE_PATTERN = /^[a-z0-9][a-z0-9._+-]{0,63}@[a-z0-9][a-z0-9-]{0,62}(?:\.[a-z0-9][a-z0-9-]{0,62})+$/;
const PACK_PATTERN = /^[a-z0-9][a-z0-9-]{0,79}$/;

/** Lowercase account scope ('host/owner', an owner, or an email address), or null when invalid. */
function normalizeAccountScope(input) {
  if (typeof input !== 'string') return null;
  const raw = input.trim().toLowerCase();
  if (!raw || raw.length > 200 || raw.includes('..')) return null;
  if (EMAIL_SCOPE_PATTERN.test(raw)) return raw;
  const v = raw.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  return (v && SCOPE_PATTERN.test(v)) ? v : null;
}

/** Lowercase verified e-mail for pack-subscription billing-portal lookup, or null when absent/invalid. */
function normalizeEmail(input) {
  if (typeof input !== 'string') return null;
  const v = input.trim().toLowerCase();
  return v && v.includes('@') && v.length <= 320 ? v : null;
}

/** Customer e-mail from a Stripe Checkout session (top-level or customer_details), normalised or null. */
function sessionCustomerEmail(session) {
  if (!session || typeof session !== 'object') return null;
  return normalizeEmail(session.customer_email) || normalizeEmail(session.customer_details && session.customer_details.email);
}

function requireSql(sql) {
  if (typeof sql !== 'function') throw new Error('sql is required');
}

/** Grant one pack for one purchase. Idempotent per (account, pack, session). Returns the row. */
async function grantEntitlement(sql, g) {
  requireSql(sql);
  const scope = normalizeAccountScope(g.accountScope);
  if (!scope || !PACK_PATTERN.test(String(g.packId || ''))) throw new Error('invalid account scope or pack id');
  const licence = g.licence ? JSON.stringify(g.licence) : null;
  const stripeCustomerId = typeof g.stripeCustomerId === 'string' && g.stripeCustomerId.trim() ? g.stripeCustomerId.trim() : null;
  const customerEmail = normalizeEmail(g.customerEmail);
  const rows = (stripeCustomerId || customerEmail)
    ? await sql`INSERT INTO account_entitlements
        (account_scope, pack_id, source_sku, stripe_session_id, stripe_subscription_id, stripe_customer_id, customer_email, licence)
      VALUES (${scope}, ${g.packId}, ${g.sourceSku}, ${g.stripeSessionId}, ${g.stripeSubscriptionId || null}, ${stripeCustomerId}, ${customerEmail}, ${licence}::jsonb)
      ON CONFLICT (account_scope, pack_id, stripe_session_id)
      DO UPDATE SET licence = CASE WHEN account_entitlements.status = 'active'
          THEN COALESCE(account_entitlements.licence, EXCLUDED.licence)
          ELSE account_entitlements.licence END,
        stripe_customer_id = CASE WHEN account_entitlements.status = 'active'
          THEN COALESCE(account_entitlements.stripe_customer_id, EXCLUDED.stripe_customer_id)
          ELSE account_entitlements.stripe_customer_id END,
        customer_email = CASE WHEN account_entitlements.status = 'active'
          THEN COALESCE(account_entitlements.customer_email, EXCLUDED.customer_email)
          ELSE account_entitlements.customer_email END
      RETURNING account_scope, pack_id, status, stripe_subscription_id, stripe_customer_id, customer_email, (licence IS NOT NULL) AS licensed`
    : await sql`INSERT INTO account_entitlements
        (account_scope, pack_id, source_sku, stripe_session_id, stripe_subscription_id, licence)
      VALUES (${scope}, ${g.packId}, ${g.sourceSku}, ${g.stripeSessionId}, ${g.stripeSubscriptionId || null}, ${licence}::jsonb)
      ON CONFLICT (account_scope, pack_id, stripe_session_id)
      DO UPDATE SET licence = CASE WHEN account_entitlements.status = 'active'
        THEN COALESCE(account_entitlements.licence, EXCLUDED.licence)
        ELSE account_entitlements.licence END
      RETURNING account_scope, pack_id, status, stripe_subscription_id, (licence IS NOT NULL) AS licensed`;
  return rows[0] || null;
}

/** Revoke every active entitlement bought under this subscription. Returns the revoked pack ids. */
async function revokeBySubscription(sql, stripeSubscriptionId) {
  requireSql(sql);
  if (!stripeSubscriptionId) return [];
  const rows = await sql`UPDATE account_entitlements SET status = 'revoked', revoked_at = NOW()
    WHERE stripe_subscription_id = ${stripeSubscriptionId} AND status = 'active'
    RETURNING account_scope, pack_id`;
  return rows.map((r) => r.pack_id);
}

/** Active pack ids for this account only; an invalid scope sees nothing. */
async function listActivePacks(sql, accountScope) {
  requireSql(sql);
  const scope = normalizeAccountScope(accountScope);
  if (!scope) return [];
  const rows = await sql`SELECT DISTINCT pack_id FROM account_entitlements
    WHERE account_scope = ${scope} AND status = 'active' ORDER BY pack_id`;
  return rows.map((r) => r && r.pack_id).filter((id) => typeof id === 'string' && id);
}

/** Revocation epoch for an account's packs: { epoch, revokedSessions } derived from revoked rows in account_entitlements. */
async function revocationEpoch(sql, accountScope, packIds, stripeSubscriptionId = null) {
  requireSql(sql);
  const scope = normalizeAccountScope(accountScope);
  const list = Array.isArray(packIds) ? [...new Set(packIds.filter((p) => typeof p === 'string' && PACK_PATTERN.test(p)))] : [];
  if (!scope || !list.length) return { epoch: 0, revokedSessions: [] };
  const packsJson = JSON.stringify(list);
  const sub = typeof stripeSubscriptionId === 'string' && stripeSubscriptionId ? stripeSubscriptionId : null;
  const rows = await sql`SELECT DISTINCT stripe_session_id FROM account_entitlements
    WHERE account_scope = ${scope} AND status = 'revoked'
      AND pack_id IN (SELECT jsonb_array_elements_text(${packsJson}::jsonb))
      AND (${sub}::text IS NULL OR stripe_subscription_id = ${sub}::text)
    ORDER BY stripe_session_id`;
  const revokedSessions = rows.map((r) => r && r.stripe_session_id).filter((s) => typeof s === 'string' && s);
  return { epoch: revokedSessions.length, revokedSessions };
}

async function hasEntitlement(sql, accountScope, packId) {
  return (await listActivePacks(sql, accountScope)).includes(packId);
}

/** Pack ids a SKU unlocks, from the catalog; null for a SKU that unlocks no pack. */
function packsForSku(skuId, catalog) {
  const s = catalog.ALL_SKUS.find((x) => x.id === skuId);
  if (!s) return null;
  if (s.kind === 'ma-pack') return [s.id];
  if (s.kind === 'ma-bundle') return catalog.MA_PACKS.filter((x) => x.kind === 'ma-pack').map((x) => x.id);
  if (s.kind === 'pack-suite') return Object.keys(catalog.PACK_SUITE_OF).filter((p) => catalog.PACK_SUITE_OF[p] === s.suite);
  return null;
}

function isPackSession(session) {
  const meta = session && session.metadata;
  return Boolean(meta && typeof meta === 'object' && meta.product === PACK_PRODUCT);
}

/** @returns {{ status: number, body: object }}; never throws. */
async function fulfilPackCheckout({ session, sql, catalog, env = process.env, log = console }) {
  const meta = session.metadata || {};
  const account = normalizeAccountScope(String(meta.account || ''));
  if (!account) return { status: 200, body: { received: true, note: 'missing_account' } };
  const packs = packsForSku(String(meta.sku || ''), typeof catalog === 'function' ? catalog() : catalog);
  if (!packs || !packs.length) return { status: 200, body: { received: true, note: 'unknown_pack_sku' } };
  const subscriptionId = typeof session.subscription === 'string' && session.subscription ? session.subscription : null;
  const customerId = typeof session.customer === 'string' && session.customer ? session.customer : null;
  const customerEmail = sessionCustomerEmail(session);
  const key = env[SIGNING_ENV];
  const granted = [];
  const revoked = [];
  try {
    for (const packId of packs) {
      const licence = key ? issuePackLicence({ accountScope: account, packId, subscriptionId }, key) : null;
      const row = await grantEntitlement(sql, { accountScope: account, packId, sourceSku: meta.sku, stripeSessionId: session.id, stripeSubscriptionId: subscriptionId, stripeCustomerId: customerId, customerEmail, licence });
      if (row && row.status === 'revoked') revoked.push(packId);
      else granted.push(packId);
    }
  } catch (err) {
    log.error('[account-entitlements] grant failed', { error: err instanceof Error ? err.message : 'unknown' });
    return { status: 500, body: { error: 'entitlement_grant_failed' } };
  }
  return { status: 200, body: { received: true, product: PACK_PRODUCT, granted, ...(revoked.length ? { revoked } : {}), licensed: Boolean(key && granted.length) } };
}

/** Webhook entry (`catalog` may be a loader, called only for a paid pack session): { status, body } for a pack session, null for any other. Nothing is granted until the money has arrived. */
async function handlePackCheckout(session, sql, catalog) {
  if (!isPackSession(session)) return null;
  if (session.payment_status !== 'paid' && session.payment_status !== 'no_payment_required') return { status: 200, body: { received: true, note: 'awaiting_payment' } };
  return fulfilPackCheckout({ session, sql, catalog });
}

/** Webhook entry: true when revocation succeeded (or had nothing to revoke), false after a logged failure. */
async function revokeOnCancel(subscriptionId, sql, log = console) {
  try { await revokeBySubscription(sql, subscriptionId); return true; } catch (err) {
    log.error('[account-entitlements] revoke failed', { error: err instanceof Error ? err.message : 'unknown' });
    return false;
  }
}

/**
 * Checkout parameters for a pack or bundle. The account comes from the signed customer session,
 * never a request body; a missing account, an unknown SKU or a SKU whose catalog sale mode is not
 * 'checkout' is refused (fail closed) and produces no session.
 * @returns {{ ok: true, params: string, mode: string, packs: string[], scope: string } | { ok: false, status: number, error: string }}
 */
function buildPackCheckoutParams({ skuId, account, baseUrl, catalog }) {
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
  return { ok: true, params: p.toString(), mode: recurring ? 'subscription' : 'payment', packs, scope };
}

/** Consent tenant for a pack purchase (GT-C.7 receipts are logged under it), or a refusal like buildPackCheckoutParams. */
function packConsentTenant({ skuId, account, catalog }) {
  const built = buildPackCheckoutParams({ skuId, account, baseUrl: '', catalog });
  return built.ok ? { ok: true, tenantId: `checkout:${built.scope}` } : built;
}

/** The route body for a refused pack purchase: the authored sentence from this module, never a provider or caught-exception text. */
function refusalBody(refusal) {
  return { error: refusal.error, code: 'invalid_request' };
}

module.exports = {
  PACK_PRODUCT, SIGNING_ENV, normalizeAccountScope, normalizeEmail, sessionCustomerEmail, grantEntitlement, revokeBySubscription, listActivePacks, revocationEpoch, hasEntitlement,
  packsForSku, isPackSession, fulfilPackCheckout, handlePackCheckout, revokeOnCancel,
  buildPackCheckoutParams, packConsentTenant, refusalBody,
};
