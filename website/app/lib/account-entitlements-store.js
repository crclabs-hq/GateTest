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

module.exports = {
  normalizeAccountScope: core.normalizeAccountScope, grantEntitlement: core.grantEntitlement,
  revokeBySubscription: core.revokeBySubscription, listActivePacks: core.listActivePacks,
  hasEntitlement: core.hasEntitlement, listActiveSubscriptions,
};
