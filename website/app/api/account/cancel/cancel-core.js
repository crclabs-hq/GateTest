'use strict';

/**
 * Self-serve cancel (GT-C.12), through the EXISTING billing-portal path only.
 *
 * The verified, signed-in account asks to cancel; we find the Stripe customer ids its
 * e-mail owns (tenant-scoped) and open a Stripe-hosted billing-portal session with the
 * existing lib/billing-portal.js createPortalSession (POST /v1/billing_portal/sessions,
 * the call the emailed-link flow already makes). The customer cancels inside Stripe's
 * portal; the store follows via the customer.subscription.updated/deleted webhooks.
 * No new Stripe endpoint is called, nothing local is changed and no price is sent.
 *
 * The portal URL is returned to the session holder only (the session cookie is the
 * credential), unlike the public e-mail form which must never return it.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { withTenantTransaction } = require('../../../lib/tenant-rls.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { createPortalSession, MAX_PORTAL_SESSIONS_PER_REQUEST } = require('../../../lib/billing-portal.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { normalizeAccountScope } = require('../../../lib/account-entitlements-store.js');

/** Distinct Stripe customers of this e-mail (and optional verified account scope) with an active subscription. */
async function findPortalCustomers(sql, email, accountScope) {
  const e = String(email || '').trim().toLowerCase();
  if (!e) throw new Error('a verified account e-mail is required');
  const [continuous, mcp] = await withTenantTransaction(sql, e, (tx) => [
    tx`SELECT stripe_customer_id FROM continuous_subscriptions
       WHERE LOWER(customer_email) = ${e} AND status = 'active' AND stripe_customer_id IS NOT NULL`,
    tx`SELECT stripe_customer_id FROM mcp_subscriptions
       WHERE LOWER(customer_email) = ${e} AND status = 'active' AND stripe_customer_id IS NOT NULL`,
  ]);
  const found = [
    ...(continuous || []).map((r) => ({ product: 'continuous', customerId: r.stripe_customer_id })),
    ...(mcp || []).map((r) => ({ product: 'mcp', customerId: r.stripe_customer_id })),
  ];
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const noSlop = require('../../../lib/no-slop-gate-store.js');
    for (const r of await noSlop.describeByEmail(sql, e)) {
      if (r.status === 'active' && r.stripeCustomerId) found.push({ product: 'no-slop-gate', customerId: r.stripeCustomerId });
    }
  } catch { /* error-ok — the store's table is absent or behind its migration: nothing to cancel there */ }
  const scope = normalizeAccountScope(typeof accountScope === 'string' ? accountScope : '');
  try {
    const [packs] = await withTenantTransaction(sql, e, (tx) => [
      scope
        ? tx`SELECT DISTINCT stripe_customer_id FROM account_entitlements
             WHERE (LOWER(account_scope) = ${e} OR LOWER(account_scope) = ${scope})
               AND status = 'active' AND stripe_subscription_id IS NOT NULL AND stripe_customer_id IS NOT NULL`
        : tx`SELECT DISTINCT stripe_customer_id FROM account_entitlements
             WHERE LOWER(account_scope) = ${e}
               AND status = 'active' AND stripe_subscription_id IS NOT NULL AND stripe_customer_id IS NOT NULL`,
    ]);
    for (const r of packs || []) found.push({ product: 'packs', customerId: r.stripe_customer_id });
  } catch { /* error-ok — account_entitlements or stripe_customer_id absent behind migration: nothing to cancel there */ }
  const seen = new Set();
  return found.filter((c) => {
    if (!/^cus_[A-Za-z0-9]{6,120}$/.test(String(c.customerId || '')) || seen.has(c.customerId)) return false; // complimentary rows have no Stripe customer
    seen.add(c.customerId);
    return true;
  });
}

/**
 * @param {Function} stripeRequestFn (method, path, formBody) => Promise<object>
 * @returns {Promise<{state:'none'|'portal'|'partial'|'failed', portals:{product:string,url:string}[]}>}
 */
async function openCancelPortal(sql, email, stripeRequestFn, baseUrl, accountScope) {
  const customers = (await findPortalCustomers(sql, email, accountScope)).slice(0, MAX_PORTAL_SESSIONS_PER_REQUEST);
  if (customers.length === 0) return { state: 'none', portals: [] };
  const returnUrl = `${String(baseUrl).replace(/\/$/, '')}/account`;
  const portals = [];
  for (const c of customers) {
    try {
      const { url } = await createPortalSession(c.customerId, returnUrl, stripeRequestFn);
      portals.push({ product: c.product, url });
    } catch { /* error-ok — counted below; Stripe's error text is never sent to the customer */ }
  }
  const state = portals.length === customers.length ? 'portal' : portals.length === 0 ? 'failed' : 'partial';
  return { state, portals };
}

module.exports = { findPortalCustomers, openCancelPortal };
