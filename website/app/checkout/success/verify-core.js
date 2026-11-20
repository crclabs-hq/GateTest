'use strict';
/* eslint-disable @typescript-eslint/no-require-imports -- plain CJS beside its tests, like lib/*.js */

/**
 * Server-side verification of a Stripe Checkout Session for the post-checkout
 * page. The page used to print "Payment received" for any visitor; now it says
 * only what Stripe says about the session id in the link.
 *
 * Read-only: one GET of the session by id, via the existing lookup
 * (`defaultFetchStripeSession`). The answer carries a state, the mode and the
 * tier GateTest itself wrote into the session metadata, nothing else. Session
 * contents (e-mail, amounts, card details) are never returned or logged.
 *
 * States: paid | unpaid | expired | not_found | not_checked (the lookup could
 * not be made: no key, timeout, a Stripe error). not_checked is never a pass.
 */

const { defaultFetchStripeSession } = require('../../lib/full-report-auth-core');

const SESSION_ID = /^cs_(test|live)_[A-Za-z0-9]{8,200}$/;
const LOOKUP_TIMEOUT_MS = 8000;
const KNOWN_TIERS = new Set(['quick', 'full', 'scan_fix', 'nuclear', 'continuous', 'mcp', 'no_slop_gate']);

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * @param {{sessionId: unknown, stripeSecretKey: string, fetchStripeSession?: Function, timeoutMs?: number}} opts
 * @returns {Promise<{state: string, mode?: string, tier?: string}>}
 */
async function verifyCheckoutSession({ sessionId, stripeSecretKey, fetchStripeSession = defaultFetchStripeSession, timeoutMs = LOOKUP_TIMEOUT_MS }) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return { state: 'not_found' };
  if (!stripeSecretKey) return { state: 'not_checked' };
  let session;
  try {
    session = await withTimeout(Promise.resolve(fetchStripeSession(sessionId, stripeSecretKey)), timeoutMs);
  } catch {
    return { state: 'not_checked' };
  }
  if (!session || typeof session !== 'object') return { state: 'not_checked' };
  if (session.object !== 'checkout.session') {
    const code = session.error && typeof session.error === 'object' ? session.error.code : '';
    return { state: code === 'resource_missing' ? 'not_found' : 'not_checked' };
  }
  const mode = session.mode === 'subscription' ? 'subscription' : 'payment';
  const meta = session.metadata && typeof session.metadata === 'object' ? session.metadata : {};
  const tier = typeof meta.tier === 'string' && KNOWN_TIERS.has(meta.tier) ? meta.tier : undefined;
  if (session.status === 'expired') return { state: 'expired', mode, tier };
  const paid = session.payment_status === 'paid' || session.payment_status === 'no_payment_required';
  if (session.status === 'complete' && paid) return { state: 'paid', mode, tier };
  return { state: 'unpaid', mode, tier };
}

module.exports = { verifyCheckoutSession, SESSION_ID };
