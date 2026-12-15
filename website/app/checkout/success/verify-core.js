'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- plain CJS beside its tests, like lib/*.js */
/**
 * Server-side verification of a Stripe Checkout Session for /checkout/success.
 * Read-only GET via defaultFetchStripeSession; returns only state, mode, tier, and
 * allowlisted entitlement flags (never e-mail, amounts, or card details).
 */
const { defaultFetchStripeSession, STRIPE_LOOKUP_TIMEOUT_MS } = require('../../lib/full-report-auth-core');

const SESSION_ID = /^cs_(test|live)_[A-Za-z0-9]{8,200}$/;
const LOOKUP_TIMEOUT_MS = STRIPE_LOOKUP_TIMEOUT_MS;
const PER_CLIENT_LIMIT = { windowMs: 60_000, maxRequests: 20 };
const GLOBAL_LIMIT = { windowMs: 60_000, maxRequests: 300 };
const GLOBAL_KEY = 'checkout-verify-global';
const NO_STORE = { 'Cache-Control': 'no-store' };
const KNOWN_TIERS = new Set(['quick', 'full', 'scan_fix', 'nuclear', 'continuous', 'mcp', 'no_slop_gate', 'starter', 'growth', 'scale', 'agency_wp', 'appsec_cloud', 'sovereign_compliance']);
const ACCOUNT_TIERS = new Set(['starter', 'growth', 'scale', 'agency_wp', 'appsec_cloud', 'sovereign_compliance']);
const KNOWN_PRODUCTS = new Set(['pack', 'org_plan', 'cart']);

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function verifyCheckoutSession({ sessionId, stripeSecretKey, fetchStripeSession = defaultFetchStripeSession, timeoutMs = LOOKUP_TIMEOUT_MS }) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return { state: 'not_found' };
  if (!stripeSecretKey) return { state: 'not_checked' };
  let session;
  try { session = await withTimeout(Promise.resolve(fetchStripeSession(sessionId, stripeSecretKey, timeoutMs)), timeoutMs + 250); }
  catch { return { state: 'not_checked' }; }
  if (!session || typeof session !== 'object') return { state: 'not_checked' };
  if (session.object !== 'checkout.session') {
    const code = session.error && typeof session.error === 'object' ? session.error.code : '';
    return { state: code === 'resource_missing' ? 'not_found' : 'not_checked' };
  }
  const mode = session.mode === 'subscription' ? 'subscription' : 'payment';
  const meta = session.metadata && typeof session.metadata === 'object' ? session.metadata : {};
  const tier = typeof meta.tier === 'string' && KNOWN_TIERS.has(meta.tier) ? meta.tier : undefined;
  const rawProduct = typeof meta.product === 'string' ? meta.product : '';
  const product = KNOWN_PRODUCTS.has(rawProduct) ? rawProduct : undefined;
  const isCart = typeof meta.skus === 'string' && Boolean(meta.skus.trim());
  const isEntitlement = Boolean(product || isCart || (tier && ACCOUNT_TIERS.has(tier)));
  const extra = {
    ...(product ? { product } : {}),
    ...(isEntitlement ? { entitlement: true, kind: isCart && product !== 'org_plan' ? 'cart' : (product || 'account') } : {}),
  };
  if (session.status === 'expired') return { state: 'expired', mode, tier, ...extra };
  const paid = session.payment_status === 'paid' || session.payment_status === 'no_payment_required';
  if (session.status === 'complete' && paid) return { state: 'paid', mode, tier, ...extra };
  return { state: 'unpaid', mode, tier, ...extra };
}

const retryAfterOf = (r) => String(Math.max(1, Math.ceil((r.resetMs || 1000) / 1000)));

function limited(check, scope) {
  if (check.failedClosed) return { status: 503, body: { state: 'not_checked' }, headers: { ...NO_STORE, 'Retry-After': '5' } };
  const retryAfter = retryAfterOf(check);
  return { status: 429, body: { state: 'rate_limited', scope, retryAfter: Number(retryAfter) }, headers: { ...NO_STORE, 'Retry-After': retryAfter } };
}

/** Order: validate id (400) -> per-client limit -> global limit -> lookup (fail closed on store error). */
async function handleVerifyRequest({ sessionId, req, clientLimiter, globalLimiter, stripeSecretKey, fetchStripeSession, timeoutMs }) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return { status: 400, body: { state: 'not_found' }, headers: NO_STORE };
  const client = await clientLimiter.guard(req);
  if (!client.allowed) {
    const retryAfter = client.headers && client.headers['Retry-After'];
    return client.status === 503 ? limited({ failedClosed: true }) : limited({ resetMs: Number(retryAfter) * 1000 }, 'client');
  }
  const global = await globalLimiter.limiter.check(GLOBAL_KEY);
  if (!global.allowed) return limited(global, 'global');
  const result = await verifyCheckoutSession({ sessionId, stripeSecretKey, fetchStripeSession, timeoutMs });
  if (result.state === 'not_checked') return { status: 503, body: { state: 'not_checked' }, headers: { ...NO_STORE, 'Retry-After': '5' } };
  return { status: 200, body: result, headers: NO_STORE };
}

module.exports = {
  verifyCheckoutSession, handleVerifyRequest,
  SESSION_ID, LOOKUP_TIMEOUT_MS, PER_CLIENT_LIMIT, GLOBAL_LIMIT,
  KNOWN_TIERS, ACCOUNT_TIERS, KNOWN_PRODUCTS,
};
