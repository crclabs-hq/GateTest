'use strict';
/**
 * Is this paid checkout session allowed to do THIS thing to THIS target?
 * (the one definition; the fix route, the scan route, the paid-scan job and the
 * full-report check all ask here and nowhere else.)
 *
 * Payment proves a purchase of a tier for a target named at checkout. It is not a
 * bearer token: before this module a session id (it appears in the success-page
 * URL) ran the fix route on any repository, any number of times, and unlocked the
 * full web/WordPress report for any site.
 *
 * decidePaidSession is pure: it takes the verified session facts and the requested
 * target and answers { ok: true, tier, targetKey } or { ok: false, reason } with a
 * fixed reason code. The target is compared after canonicalisation with the repo's
 * own URL parser (repo-ownership.js parseRepo): exact host, owner and name, owner
 * and name case-insensitive, never a substring test. A session with no tier or no
 * target in its metadata is refused: missing is not "any".
 */

const { parseRepo } = require('./repo-ownership');
const { withScheme } = require('./repo-url');
const { normalizeFixTier } = require('./fix-tier-allowlist');

/** Which tiers grant which capability. The tier ids are the checkout tier table's (checkout-tiers.ts). */
const CAPABILITY_TIERS = Object.freeze({
  scan: Object.freeze(['quick', 'full', 'scan_fix', 'nuclear']),
  fix: Object.freeze(['scan_fix', 'nuclear']),
  full_report_web: Object.freeze(['web_scan']),
  full_report_wp: Object.freeze(['wp_health']),
});

const REASONS = Object.freeze({
  not_paid: 'This checkout session is not paid.',
  unknown_capability: 'Unknown capability.',
  tier_not_entitled: 'This purchase does not include that. Upgrade to run it.',
  metadata_missing: 'This checkout session does not record what it was bought for.',
  target_invalid: 'The target is not a valid address.',
  target_mismatch: 'This checkout session was bought for a different target.',
});


/** "github.com/Owner/Repo.git" or a full URL -> { host, owner, name, key } (lower case) or null. */
function canonicalRepo(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  const full = withScheme(raw);
  const parsed = full === null ? null : parseRepo(full);
  if (!parsed) return null;
  const [host, owner, name] = parsed.key.split('/');
  if (!host || !owner || !name) return null;
  return { host, owner, name, key: parsed.key };
}

/** "https://Example.com/path" or "example.com" -> "example.com" (the exact host, port kept) or null. */
function canonicalSiteHost(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  let u;
  const full = withScheme(raw);
  if (full === null) return null;
  try { u = new URL(full); } catch { return null; } // error-ok: an unparseable address is refused as target_invalid
  if (!/^https?:$/.test(u.protocol) || !u.hostname.includes('.')) return null;
  return u.host.toLowerCase().replace(/\.$/, '');
}

const refuse = (reason) => ({ ok: false, reason, message: REASONS[reason] });

/**
 * @param {object} p
 * @param {'scan'|'fix'|'full_report_web'|'full_report_wp'} p.capability
 * @param {{paid?: boolean, tier?: string, repoUrl?: string, targetUrl?: string}} p.session  from Stripe, verified by the caller
 * @param {{repoUrl?: string, url?: string}} p.target  what the request asks for
 */
function decidePaidSession({ capability, session, target }) {
  const allowed = CAPABILITY_TIERS[capability];
  if (!allowed) return refuse('unknown_capability');
  const s = session && typeof session === 'object' ? session : {};
  if (s.paid !== true) return refuse('not_paid');
  const rawTier = typeof s.tier === 'string' ? s.tier.trim() : '';
  if (!rawTier) return refuse('metadata_missing');
  const tier = capability === 'fix' ? normalizeFixTier(rawTier) : rawTier;
  if (!tier || !allowed.includes(tier)) return refuse('tier_not_entitled');
  const t = target && typeof target === 'object' ? target : {};

  if (capability === 'full_report_web' || capability === 'full_report_wp') {
    if (!s.targetUrl) return refuse('metadata_missing');
    const bought = canonicalSiteHost(s.targetUrl);
    const asked = canonicalSiteHost(t.url);
    if (!bought) return refuse('metadata_missing');
    if (!asked) return refuse('target_invalid');
    return bought === asked ? { ok: true, tier, targetKey: bought } : refuse('target_mismatch');
  }

  if (!s.repoUrl) return refuse('metadata_missing');
  const bought = canonicalRepo(s.repoUrl);
  const asked = canonicalRepo(t.repoUrl);
  if (!bought) return refuse('metadata_missing');
  if (!asked) return refuse('target_invalid');
  return bought.key === asked.key ? { ok: true, tier, targetKey: bought.key, target: asked } : refuse('target_mismatch');
}

module.exports = { decidePaidSession, canonicalRepo, canonicalSiteHost, CAPABILITY_TIERS, REASONS };
