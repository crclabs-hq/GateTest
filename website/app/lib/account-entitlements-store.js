'use strict';
/**
 * account_entitlements store. The one home is src/core/account-entitlements.js (GT-C.6, migration 0024);
 * this module re-exports it for the website and adds the one read GT-C.8 needs (the account's live
 * subscriptions, for the billing portal). Every query is parameterised and scoped by account_scope.
 */
const core = require('../../../src/core/account-entitlements');

/** Distinct live subscription ids behind this account's active entitlements (tenant-scoped). */
async function listActiveSubscriptions(sql, accountScope) {
  if (typeof sql !== 'function') throw new Error('sql is required');
  const scope = core.normalizeAccountScope(accountScope);
  if (!scope) return [];
  const rows = await sql`SELECT DISTINCT stripe_subscription_id FROM account_entitlements
    WHERE account_scope = ${scope} AND status = 'active' AND stripe_subscription_id IS NOT NULL
    ORDER BY stripe_subscription_id`;
  return rows.map((r) => r.stripe_subscription_id);
}

/** Distinct live subscription ids behind this account's active entitlements owned by this verified e-mail. */
async function listOwnedActiveSubscriptions(sql, accountScope, customerEmail) {
  if (typeof sql !== 'function') throw new Error('sql is required');
  const scope = core.normalizeAccountScope(accountScope);
  const email = core.normalizeEmail(customerEmail);
  if (!scope || !email) return [];
  const rows = await sql`SELECT DISTINCT stripe_subscription_id FROM account_entitlements
    WHERE account_scope = ${scope} AND LOWER(customer_email) = ${email}
      AND status = 'active' AND stripe_subscription_id IS NOT NULL
    ORDER BY stripe_subscription_id`;
  return rows.map((r) => r.stripe_subscription_id);
}

/** True when every pack is already active for this account: the one "already owned" rule (add-on and cart). */
async function ownsAllPacks(sql, accountScope, packs) {
  const active = await core.listActivePacks(sql, accountScope);
  return packs.length > 0 && packs.every((p) => active.includes(p));
}

module.exports = {
  ownsAllPacks,
  ORG_PLAN_PRODUCT: core.ORG_PLAN_PRODUCT, ORG_PLAN_PREFIX: core.ORG_PLAN_PREFIX, orgPlanPackId: core.orgPlanPackId,
  normalizeAccountScope: core.normalizeAccountScope, normalizeEmail: core.normalizeEmail, grantEntitlement: core.grantEntitlement,
  revokeBySubscription: core.revokeBySubscription, listActivePacks: core.listActivePacks,
  getActiveOrgPlan: core.getActiveOrgPlan, checkCommitterCap: core.checkCommitterCap,
  revocationEpoch: core.revocationEpoch, hasEntitlement: core.hasEntitlement, listActiveSubscriptions, listOwnedActiveSubscriptions,
};
