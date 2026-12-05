'use strict';

/**
 * Fix-tier allow-list (GT-F.38): single source of truth for which paid scan tiers
 * may invoke `/api/scan/fix`. Paid sessions allow ONLY `scan_fix` (Scan + Fix) and
 * `forensic` / `nuclear` (Forensic). Scan-only (`quick`, `full`), `free`, URL/subscription,
 * conflicting, unknown, and empty/missing tiers are refused fail-closed with HTTP 403
 * and `Cache-Control: private, no-store`. Hosted-MCP subscribers authenticate via the
 * authorized MCP API key path (`mcp-fix-entitlement.js`).
 */

const FIX_TIER_CANONICAL = Object.freeze({
  scan_fix: 'scan_fix',
  forensic: 'nuclear',
  nuclear: 'nuclear',
});

const FIX_ELIGIBLE_TIERS = Object.freeze(['scan_fix', 'forensic', 'nuclear']);
const FIX_TIER_REFUSAL_HEADERS = Object.freeze({ 'Cache-Control': 'private, no-store' });

const FIX_TIER_ERROR_COPY = Object.freeze({
  tier_not_entitled: 'This payment tier is scan-only and does not include auto-fix. Upgrade to Scan + Fix or Forensic to run auto-fix.',
  metadata_missing: 'This checkout session does not record a fix-eligible tier. Scan + Fix or Forensic is required to run auto-fix.',
  tier_mismatch: 'This checkout session has conflicting payment tier metadata and cannot run auto-fix.',
});

const refuse = (reason, error) => ({
  ok: false,
  status: 403,
  headers: { ...FIX_TIER_REFUSAL_HEADERS },
  body: { error, code: 'fix_tier_not_allowed', reason },
});

/**
 * Normalize a raw tier identifier into its canonical checkout tier id iff allowed
 * for paid auto-fix (`scan_fix` or Forensic `nuclear`); otherwise null.
 * @param {unknown} raw
 * @returns {'scan_fix' | 'nuclear' | null}
 */
function normalizeFixTier(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  if (!key || !Object.prototype.hasOwnProperty.call(FIX_TIER_CANONICAL, key)) return null;
  return FIX_TIER_CANONICAL[key];
}

/** @param {unknown} tier @returns {boolean} */
function isFixEligibleTier(tier) {
  return normalizeFixTier(tier) !== null;
}

/**
 * Resolve the authoritative tier from checkout session and PaymentIntent metadata.
 * Fails closed (403) when both are non-empty and disagree after normalization.
 * @param {unknown} sessionTier
 * @param {unknown} paymentIntentTier
 */
function resolveAuthoritativeFixTier(sessionTier, paymentIntentTier) {
  const s = typeof sessionTier === 'string' ? sessionTier.trim() : '';
  const p = typeof paymentIntentTier === 'string' ? paymentIntentTier.trim() : '';
  if (s && p) {
    const sNorm = normalizeFixTier(s) || s.toLowerCase();
    const pNorm = normalizeFixTier(p) || p.toLowerCase();
    if (sNorm !== pNorm) return refuse('tier_not_entitled', FIX_TIER_ERROR_COPY.tier_mismatch);
    return { ok: true, tier: s };
  }
  return { ok: true, tier: s || p || undefined };
}

/**
 * Enforce the paid fix-tier allow-list fail-closed with HTTP 403 and `private, no-store`.
 * @param {unknown} tier
 */
function assertFixTierAllowed(tier) {
  if (typeof tier !== 'string' || !tier.trim()) {
    return refuse('metadata_missing', FIX_TIER_ERROR_COPY.metadata_missing);
  }
  const canonical = normalizeFixTier(tier);
  if (!canonical) return refuse('tier_not_entitled', FIX_TIER_ERROR_COPY.tier_not_entitled);
  return { ok: true, tier: canonical };
}

module.exports = {
  FIX_ELIGIBLE_TIERS,
  FIX_TIER_CANONICAL,
  FIX_TIER_REFUSAL_HEADERS,
  FIX_TIER_ERROR_COPY,
  normalizeFixTier,
  isFixEligibleTier,
  resolveAuthoritativeFixTier,
  assertFixTierAllowed,
};
