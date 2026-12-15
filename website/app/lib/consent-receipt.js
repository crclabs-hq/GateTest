'use strict';

/**
 * Checkout clickwrap consent receipts (GT-C.7). No Checkout Session is created unless a
 * logged, unconsumed, tier-matching receipt exists; anything else fails closed.
 * Every query runs in a strict tenant transaction with parameterised SQL.
 * Terms wording lives on the legal pages (Boss Rule 3); this file only links to and versions them.
 */

const crypto = require('crypto');
const { assertSchema } = require('./migrate/require-schema');
const { normalizeTenantId, withTenantQuery } = require('./tenant-rls');
const { withScheme } = require('./repo-url');

const CONSENT_SCHEMA_VERSION = 23;
/** Bump when the legal pages change; receipts record which version the buyer accepted. */
const CURRENT_TERMS_VERSION = '2026-12-10';
const RECEIPT_TTL_MINUTES = 60;
const BUSINESS_IN_TRADE_VALUES = ['business', 'consumer'];
const MAX_UA_LENGTH = 400;
/** The No-Slop Gate subscription has no TIERS entry; it carries its own consent tier key. */
const NO_SLOP_TIER = 'no_slop_gate';

class ConsentRequiredError extends Error {
  constructor(reason) {
    super(`consent required: ${reason}`);
    this.name = 'ConsentRequiredError';
    this.code = 'consent_required';
    this.reason = reason;
  }
}

/** Stripe Checkout Session params every session must carry (consent_collection + tax ids). */
function consentSessionParams(receiptId, receipt, env = process.env) {
  const key = String((env && env.STRIPE_SECRET_KEY) || '');
  // Unactivated Stripe Sandboxes lock Public Details (ToS URL) until incorporation KYC;
  // allow skipping Stripe's hosted ToS checkbox ONLY for explicit test-key Sandbox runs (never live keys).
  const skipSandboxTos = Boolean(env && env.GATETEST_SANDBOX_SKIP_STRIPE_TOS === '1' && /^(?:sk|rk)_test_/.test(key));
  const params = {
    ...(skipSandboxTos ? {} : { 'consent_collection[terms_of_service]': 'required' }),
    'tax_id_collection[enabled]': 'true',
    'metadata[consent_receipt_id]': receiptId,
  };
  if (receipt) {
    params['metadata[business_in_trade]'] = String(receipt.business_in_trade);
    params['metadata[immediate_delivery_waiver]'] = 'true';
    params['metadata[terms_version]'] = String(receipt.terms_version);
  }
  return params;
}

/** Add the consent params to a URLSearchParams body (Stripe form encoding); returns the same object. */
function withConsentParams(params, extra) {
  for (const [k, v] of Object.entries(extra || {})) params.set(k, v);
  return params;
}

/** The 4xx body a route or creator returns for a refusal; null when `err` is not a consent refusal. */
function consentRefusalBody(err) {
  if (!err || err.code !== 'consent_required') return null;
  return { error: 'Consent is required to continue', code: 'consent_required' };
}

/** The one tenant key a checkout is logged under: the repo owner, the site host, or the key tier. */
function tenantIdForCheckout(tier, input) {
  const i = input || {};
  if (tier === 'mcp') return 'checkout:mcp';
  if (tier === NO_SLOP_TIER) {
    const { normalizeOwnerScope } = require('./no-slop-gate-store');
    const scope = normalizeOwnerScope(typeof i.owner === 'string' && i.owner ? i.owner : i.repoUrl);
    if (!scope) throw new ConsentRequiredError('no owner to attribute the consent to');
    return `checkout:${scope}`;
  }
  let parseFailure = null;
  if (typeof i.repoUrl === 'string' && i.repoUrl.trim()) {
    try {
      const u = new URL(withScheme(i.repoUrl.trim()) || '');
      const owner = u.pathname.split('/').filter(Boolean)[0];
      if (/^https?:$/.test(u.protocol) && u.host && owner) return `checkout:${u.host}/${owner}`;
    } catch (err) {
      parseFailure = `repository URL unparseable (${err && err.name ? err.name : 'error'})`;
    }
  }
  if (typeof i.url === 'string' && i.url.trim()) {
    try {
      const raw = i.url.trim();
      return `checkout:${new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`).host}`;
    } catch (err) {
      parseFailure = `site URL unparseable (${err && err.name ? err.name : 'error'})`;
    }
  }
  throw new ConsentRequiredError(parseFailure || 'no repository or site to attribute the consent to');
}

/** Mandatory boxes: terms ticked, a trade selection made, immediate-delivery waiver ticked. */
function validateConsentInput(input) {
  const i = input || {};
  const errors = [];
  if (i.termsAccepted !== true) errors.push('terms_not_accepted');
  if (!BUSINESS_IN_TRADE_VALUES.includes(i.businessInTrade)) errors.push('business_in_trade_missing');
  if (i.immediateDeliveryWaiver !== true) errors.push('immediate_delivery_waiver_missing');
  if (i.termsVersion !== CURRENT_TERMS_VERSION) errors.push('terms_version_stale');
  return { ok: errors.length === 0, errors };
}

function hashIp(ip) {
  return ip ? crypto.createHash('sha256').update(String(ip)).digest('hex') : null;
}

async function recordConsentReceipt(sql, { tenantId, tier, input, ip = null, userAgent = null } = {}) {
  const tenant = normalizeTenantId(tenantId);
  if (typeof tier !== 'string' || !tier) throw new ConsentRequiredError('tier missing');
  const v = validateConsentInput(input);
  if (!v.ok) throw new ConsentRequiredError(v.errors.join(','));
  await assertSchema(CONSENT_SCHEMA_VERSION);
  const receiptId = `cr_${crypto.randomUUID()}`;
  const ua = typeof userAgent === 'string' ? userAgent.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, MAX_UA_LENGTH) : null;
  const rows = await withTenantQuery(sql, tenant, (tx) => tx`INSERT INTO checkout_consent_receipts
    (receipt_id, tenant_id, tier, terms_version, terms_accepted, business_in_trade, immediate_delivery_waiver, ip_hash, user_agent)
    VALUES (${receiptId}, ${tenant}, ${tier}, ${input.termsVersion}, TRUE, ${input.businessInTrade}, TRUE, ${hashIp(ip)}, ${ua})
    RETURNING receipt_id, created_at`);
  if (!Array.isArray(rows) || !rows[0]) throw new Error('consent receipt not logged: INSERT returned no rows.');
  return { receiptId: rows[0].receipt_id, createdAt: rows[0].created_at };
}

/** Atomically claim a receipt (one session per receipt). Returns true only on a fresh, matching, unconsumed receipt. */
async function claimConsentReceiptRow(sql, { tenantId, tier, receiptId } = {}) {
  if (typeof receiptId !== 'string' || !receiptId) return null;
  const tenant = normalizeTenantId(tenantId);
  await assertSchema(CONSENT_SCHEMA_VERSION);
  const rows = await withTenantQuery(sql, tenant, (tx) => tx`UPDATE checkout_consent_receipts
    SET consumed_at = NOW()
    WHERE receipt_id = ${receiptId} AND LOWER(tenant_id) = ${tenant} AND tier = ${tier}
      AND consumed_at IS NULL AND created_at > NOW() - make_interval(mins => ${RECEIPT_TTL_MINUTES})
    RETURNING receipt_id, business_in_trade, terms_version`);
  return Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
}

async function claimConsentReceipt(sql, args) {
  return (await claimConsentReceiptRow(sql, args)) !== null;
}

async function releaseConsentReceipt(sql, { tenantId, receiptId }) {
  const tenant = normalizeTenantId(tenantId);
  await withTenantQuery(sql, tenant, (tx) => tx`UPDATE checkout_consent_receipts
    SET consumed_at = NULL WHERE receipt_id = ${receiptId} AND LOWER(tenant_id) = ${tenant} AND stripe_session_id IS NULL`);
}

async function attachSessionToReceipt(sql, { tenantId, receiptId, sessionId }) {
  const tenant = normalizeTenantId(tenantId);
  await withTenantQuery(sql, tenant, (tx) => tx`UPDATE checkout_consent_receipts
    SET stripe_session_id = ${String(sessionId)}
    WHERE receipt_id = ${receiptId} AND LOWER(tenant_id) = ${tenant}`);
}

/**
 * The only way a route should create a Checkout Session. `createSession(extraParams)` is called
 * only after a receipt is claimed; a refusal, an unreadable database or a failed session leaves no session.
 */
/** Best-effort receipt bookkeeping: the checkout outcome stands, but a failed write is surfaced, never swallowed. */
function logBookkeepingFailure(step) {
  return (err) => {
    console.warn(`[consent-receipt] ${step} failed:`, err && err.message ? err.message : err);
  };
}

async function createCheckoutSessionWithConsent(sql, { tenantId, tier, receiptId, createSession } = {}) {
  if (typeof createSession !== 'function') throw new TypeError('createSession callback required.');
  let claimed;
  try {
    claimed = await claimConsentReceiptRow(sql, { tenantId, tier, receiptId });
  } catch (err) {
    throw new ConsentRequiredError(`consent store unavailable (${err && err.code ? err.code : 'error'})`);
  }
  if (!claimed) throw new ConsentRequiredError('no valid logged consent receipt for this checkout');
  let session;
  try {
    session = await createSession(consentSessionParams(receiptId, claimed));
  } catch (err) {
    await releaseConsentReceipt(sql, { tenantId, receiptId }).catch(logBookkeepingFailure('release'));
    throw err;
  }
  if (!session || session.error || !session.id) {
    await releaseConsentReceipt(sql, { tenantId, receiptId }).catch(logBookkeepingFailure('release'));
    return session;
  }
  await attachSessionToReceipt(sql, { tenantId, receiptId, sessionId: session.id }).catch(logBookkeepingFailure('attach session'));
  return session;
}

module.exports = {
  CONSENT_SCHEMA_VERSION,
  CURRENT_TERMS_VERSION,
  RECEIPT_TTL_MINUTES,
  BUSINESS_IN_TRADE_VALUES,
  NO_SLOP_TIER,
  withConsentParams,
  consentRefusalBody,
  ConsentRequiredError,
  consentSessionParams,
  tenantIdForCheckout,
  validateConsentInput,
  recordConsentReceipt,
  claimConsentReceipt,
  createCheckoutSessionWithConsent,
};
