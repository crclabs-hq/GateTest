'use strict';

/**
 * The ONE answer to "did this checkout session pay?" for the paid work routes
 * (/api/scan/run and /api/scan/fix), in three states (doctrine 1):
 *
 *   paid         the session exists and its PaymentIntent succeeded
 *   denied       a definite no: no such or malformed session, no payment intent,
 *                a payment that did not succeed. 402, the texts the routes always sent.
 *   not_checked  the lookup did not happen or could not be read (no key, timeout, network,
 *                provider 429/5xx/401/403, an error body that is not "no such object", a
 *                truncated or empty reply). 503 with the shared sentence; never a 402, because
 *                "our provider is failing" must not read as "your checkout is invalid".
 *
 * Fail closed: only `paid` lets work start. Pure of HTTP framework (the routes wrap the
 * parts in NextResponse), so tests/paid-checkout-lookup.test.js drives it against a stub.
 * Transport: the bounded defaultFetchStripeObject (5 s overall deadline per lookup).
 */

const { defaultFetchStripeObject } = require('./full-report-auth-core');
const { paymentNotCheckedBody, PAYMENT_NOT_CHECKED_HEADERS } = require('./payment-not-checked');

const DENIED_INVALID = 'Invalid or incomplete checkout session';
const DENIED_UNPAID = 'Payment not completed';

/**
 * Read one provider reply: 'ok' (a real object), 'missing' (the provider says there is no
 * such object: a definite no) or 'not_checked' (anything else: an error body of any other
 * kind, an empty or truncated reply, a non-object). `detail` carries the status and the
 * provider's error type/code for the operator line.
 */
function classifyProviderReply(body) {
  if (!body || typeof body !== 'object') return { kind: 'not_checked', reason: 'bad_response', body: null };
  if (body.error && typeof body.error === 'object') {
    if (body.error.code === 'resource_missing') return { kind: 'missing', reason: 'not_found', body };
    return { kind: 'not_checked', reason: 'provider_error', body };
  }
  if (typeof body.id !== 'string') return { kind: 'not_checked', reason: 'bad_response', body };
  return { kind: 'ok', reason: 'ok', body };
}

/** One operator line: fixed words, status, provider error type/code (40 safe characters each). Never the key, id or body. */
function logNotChecked(reason, body) {
  const safe = (v) => (typeof v === 'string' ? v.replace(/[^\w.-]/g, '').slice(0, 40) : '') || 'none';
  const e = body && typeof body === 'object' && body.error && typeof body.error === 'object' ? body.error : {};
  const status = body && typeof body.httpStatus === 'number' ? body.httpStatus : 'unknown';
  console.error(`[GateTest] paid-checkout: payment lookup not checked reason=${reason} http=${status} type=${safe(e.type)} code=${safe(e.code)}`);
}

const notChecked = (reason, body) => {
  logNotChecked(reason, body);
  return { state: 'not_checked', reason, status: 503, body: paymentNotCheckedBody(), headers: { ...PAYMENT_NOT_CHECKED_HEADERS } };
};
const denied = (reason, error) => ({ state: 'denied', reason, status: 402, body: { error }, headers: {} });

/** One bounded GET; a throw (timeout, network, oversize) is a lookup that did not happen. */
async function get(fetchObject, path, key) {
  try {
    return { reply: await fetchObject(path, key) };
  } catch (err) {
    console.error(`[GateTest] paid-checkout: payment lookup failed: ${err instanceof Error ? err.message.slice(0, 80) : 'error'}`);
    return { threw: true };
  }
}

/**
 * @param {{sessionId: string, stripeSecretKey: string, fetchObject?: (path: string, key: string) => Promise<object>}} opts
 *   `sessionId` is non-empty (the caller owns its own "missing session" 402 text).
 * @returns {Promise<{state:'paid', session: object, pi: object}
 *   | {state:'denied'|'not_checked', reason: string, status: number, body: object, headers: Record<string,string>}>}
 */
async function lookupPaidCheckout({ sessionId, stripeSecretKey, fetchObject = defaultFetchStripeObject }) {
  if (!stripeSecretKey) return notChecked('not_configured', null);
  // Stripe ids are word characters; anything else can never name a session (and is never put in a path).
  if (typeof sessionId !== 'string' || !/^\w{1,200}$/.test(sessionId)) return denied('malformed_session', DENIED_INVALID);

  const s = await get(fetchObject, `/v1/checkout/sessions/${sessionId}`, stripeSecretKey);
  if (s.threw) return notChecked('lookup_failed', null);
  const sc = classifyProviderReply(s.reply);
  if (sc.kind === 'not_checked') return notChecked(sc.reason, sc.body);
  if (sc.kind === 'missing') return denied('not_found', DENIED_INVALID);
  const session = sc.body;
  if (typeof session.payment_intent !== 'string' || !/^\w{1,200}$/.test(session.payment_intent)) {
    return denied('no_payment_intent', DENIED_INVALID);
  }

  const p = await get(fetchObject, `/v1/payment_intents/${session.payment_intent}`, stripeSecretKey);
  if (p.threw) return notChecked('lookup_failed', null);
  const pc = classifyProviderReply(p.reply);
  if (pc.kind === 'not_checked') return notChecked(pc.reason, pc.body);
  if (pc.kind === 'missing') return denied('pi_not_found', DENIED_UNPAID);
  const pi = pc.body;
  if (typeof pi.status !== 'string') return notChecked('bad_response', pi);
  if (pi.status !== 'succeeded') return denied('not_succeeded', DENIED_UNPAID);
  return { state: 'paid', session, pi };
}

module.exports = { lookupPaidCheckout, classifyProviderReply, DENIED_INVALID, DENIED_UNPAID };
