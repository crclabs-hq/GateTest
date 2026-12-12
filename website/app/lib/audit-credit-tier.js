'use strict';
/**
 * Audit-credit tiers (GT-C.8), one definition. Only audits that run on a repository can be delivered
 * from a cart: the live-site audits (web_scan, wp_health) are delivered by the website-only flow, which
 * needs a Stripe session carrying that tier and a target named at checkout (paid-session.js), so a cart
 * cannot sell them. tierForApiRow is the scan worker's one rule for a credit-redeemed api row.
 */
const REPO_AUDIT_TIERS = Object.freeze(['quick', 'full', 'scan_fix', 'nuclear']);
const CREDIT_SOURCE = 'audit_credit';

/** The tier a queued api row runs at: the credit's own tier for a credit row, the worker's tier for any other. */
function tierForApiRow(metadata, workerTier) {
  if (!metadata || metadata.source !== CREDIT_SOURCE) return workerTier;
  return typeof metadata.tier === 'string' && REPO_AUDIT_TIERS.includes(metadata.tier) ? metadata.tier : workerTier;
}

module.exports = { REPO_AUDIT_TIERS, CREDIT_SOURCE, tierForApiRow };
