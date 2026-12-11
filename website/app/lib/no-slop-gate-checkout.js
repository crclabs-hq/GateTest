'use strict';
/**
 * Stripe Checkout Session for the No-Slop Gate (monthly, per org; ADR-011).
 *
 * mode=subscription with inline recurring price_data (no dashboard price id,
 * the Continuous pattern), charged up front. The amount comes from
 * NO_SLOP_GATE_USD_PER_MONTH; nothing here types the price.
 *
 * This is a Checkout Session creator, so it is gated by lib/sales-pause.js
 * exactly as POST /api/checkout is (tests/sales-pause.test.js enforces it).
 */

const { salesPaused, salesPausedBody } = require('./sales-pause');
const { SITE_URL } = require('./site-url');
const { defaultStripeRequest, isValidEmail } = require('./billing-portal');
const consentReceipts = require('./consent-receipt');
const { normalizeOwnerScope } = require('./no-slop-gate-store');
const {
  NO_SLOP_GATE_USD_PER_MONTH,
  NO_SLOP_GATE_PRODUCT,
  NO_SLOP_GATE_NAME,
  NO_SLOP_GATE_CHECKS,
} = require('./no-slop-gate-product');

/** { owner, repoUrl?, email? } from the request body, or the reason it is refused. */
function validateCheckoutInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, error: 'Invalid request body' };
  }
  const source = typeof body.owner === 'string' && body.owner ? body.owner : body.repoUrl;
  const ownerScope = normalizeOwnerScope(typeof source === 'string' ? source : '');
  if (!ownerScope) {
    return { ok: false, status: 400, error: 'A Merjax or GitHub owner (or a repository URL under it) is required' };
  }
  const rawEmail = typeof body.email === 'string' ? body.email.trim() : '';
  if (rawEmail && !isValidEmail(rawEmail)) {
    return { ok: false, status: 400, error: 'That e-mail address is not valid' };
  }
  return { ok: true, ownerScope, email: rawEmail || null };
}

/** The URL-encoded Stripe form body. */
function buildCheckoutParams({ ownerScope, email, baseUrl = SITE_URL }) {
  const params = new URLSearchParams({
    mode: 'subscription',
    'metadata[product]': NO_SLOP_GATE_PRODUCT,
    'metadata[owner]': ownerScope,
    'metadata[email]': email || '',
    'subscription_data[metadata][product]': NO_SLOP_GATE_PRODUCT,
    'subscription_data[metadata][owner]': ownerScope,
    'line_items[0][price_data][currency]': 'usd',
    'line_items[0][price_data][unit_amount]': String(NO_SLOP_GATE_USD_PER_MONTH * 100),
    'line_items[0][price_data][recurring][interval]': 'month',
    'line_items[0][price_data][product_data][name]': NO_SLOP_GATE_NAME,
    'line_items[0][price_data][product_data][description]':
      `One subscription covers every repository under ${ownerScope}. Checks: ${NO_SLOP_GATE_CHECKS.join('; ')}. The API key is emailed when checkout completes. Cancel anytime.`,
    'line_items[0][quantity]': '1',
    success_url: `${baseUrl}/no-slop?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${baseUrl}/no-slop?checkout=cancelled`,
  });
  if (email) params.set('customer_email', email);
  return params.toString();
}

/**
 * Validate, then create the session. Sales-pause is checked first, before the
 * Stripe key and the body are looked at.
 * @param {unknown} body
 * @param {{ env?: Record<string,string|undefined>, stripeRequest?: Function, baseUrl?: string, consent?: { sql?: unknown, receiptId?: unknown }, createWithConsent?: Function }} [deps]
 * @returns {Promise<{ status: number, body: Record<string, unknown> }>}
 */
async function createNoSlopCheckoutSession(body, deps = {}) {
  if (salesPaused(deps.env)) return { status: 503, body: salesPausedBody() };
  const env = deps.env || process.env;
  if (!env.STRIPE_SECRET_KEY) return { status: 503, body: { error: 'Payments not configured yet' } };
  const input = validateCheckoutInput(body);
  if (!input.ok) return { status: input.status, body: { error: input.error } };
  const request = deps.stripeRequest || defaultStripeRequest;
  // GT-C.7: no session without a logged consent receipt. deps.consent = { sql, receiptId }; absent -> refused.
  const consent = deps.consent || {};
  const withConsent = deps.createWithConsent || consentReceipts.createCheckoutSessionWithConsent;
  try {
    const formBody = buildCheckoutParams({ ownerScope: input.ownerScope, email: input.email, baseUrl: deps.baseUrl });
    const session = await withConsent(consent.sql, {
      tenantId: consentReceipts.tenantIdForCheckout(consentReceipts.NO_SLOP_TIER, { owner: input.ownerScope }),
      tier: consentReceipts.NO_SLOP_TIER,
      receiptId: consent.receiptId,
      createSession: (extra) => request('POST', '/v1/checkout/sessions', consentReceipts.withConsentParams(new URLSearchParams(formBody), extra).toString()),
    });
    if (!session || !session.url) return { status: 502, body: { error: 'Checkout failed. Please try again or contact support.' } };
    return { status: 200, body: { checkoutUrl: session.url, sessionId: session.id } };
  } catch (err) {
    const refusal = consentReceipts.consentRefusalBody(err);
    if (refusal) return { status: 400, body: refusal };
    console.error('[GateTest] No-Slop Gate checkout failed:', err instanceof Error ? err.message : 'unknown');
    return { status: 500, body: { error: 'Checkout failed. Please try again or contact support.' } };
  }
}

module.exports = { validateCheckoutInput, buildCheckoutParams, createNoSlopCheckoutSession };
