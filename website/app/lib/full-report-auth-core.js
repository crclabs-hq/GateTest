/**
 * Pure decision logic for full-report-auth.ts — kept in plain JS (not TS)
 * specifically so it's unit-testable via `node --test` the same way
 * anthropic-error.js is (this repo has no ts-node/tsx loader registered,
 * so .ts lib files can't be required directly from tests). The TS wrapper
 * (full-report-auth.ts) does the Next.js-specific I/O (reading the
 * request, calling isAdminRequestAsync, hitting the real Stripe API) and
 * delegates the actual yes/no decision here.
 */

'use strict';

const https = require('https');
const { decidePaidSession } = require('./paid-session');

/**
 * Decide whether a scan request may receive the full (unpaywalled) report, in
 * THREE states (doctrine 1): granted, denied (a definite answer: no payment, the
 * wrong binding, no such session, a malformed id) and not_checked (the lookup could
 * not be made or understood: no key, timeout, 5xx, 429, network error, truncated or
 * empty reply). not_checked never grants; callers show it as "could not confirm",
 * never as "you have not paid".
 * NEVER derives granted from anything the caller merely asserts: `isAdmin` must
 * come from a verified admin check, and `sessionId` is only trusted once
 * `fetchStripeSession` confirms Stripe itself says payment_status is "paid".
 *
 * @param {object} opts
 * @param {boolean} opts.isAdmin
 * @param {string|undefined} opts.sessionId
 * @param {string} opts.stripeSecretKey
 * @param {(sessionId: string, stripeSecretKey: string) => Promise<{payment_status?: string, metadata?: Record<string,string>}>} opts.fetchStripeSession
 * @param {'full_report_web'|'full_report_wp'|undefined} opts.capability  which report the request is for
 * @param {string|undefined} opts.url  the site the request scans
 * @returns {Promise<{access: 'granted'|'denied'|'not_checked', reason: string}>}
 */
async function resolveFullReportAccessState({ isAdmin, sessionId, stripeSecretKey, fetchStripeSession, capability, url }) {
  if (isAdmin) return { access: 'granted', reason: 'admin' };
  if (!sessionId || typeof sessionId !== 'string') return { access: 'denied', reason: 'no_session' };
  // Stripe ids are word characters; anything else can never name a session.
  if (!/^\w{1,200}$/.test(sessionId)) return { access: 'denied', reason: 'malformed_session' };
  if (!stripeSecretKey) return { access: 'not_checked', reason: 'not_configured' };

  let session;
  try {
    session = await fetchStripeSession(sessionId, stripeSecretKey);
  } catch (err) {
    console.error('[GateTest] full-report-auth: Stripe session lookup failed:', err);
    return { access: 'not_checked', reason: 'lookup_failed' };
  }
  if (!session || typeof session !== 'object') {
    logNotChecked('bad_response', null);
    return { access: 'not_checked', reason: 'bad_response' };
  }
  if (session.error && typeof session.error === 'object') {
    // Only Stripe saying the session does not exist is a definite "no"; any other error
    // (rate limit, api error, bad key) is a check that did not happen.
    if (session.error.code === 'resource_missing') return { access: 'denied', reason: 'not_found' };
    logNotChecked('stripe_error', session);
    return { access: 'not_checked', reason: 'stripe_error' };
  }
  // A truncated or empty reply parses to {}: no payment_status is an unreadable answer, not "unpaid".
  if (typeof session.payment_status !== 'string') {
    logNotChecked('bad_response', session);
    return { access: 'not_checked', reason: 'bad_response' };
  }
  // Paid is not enough: the session must be for THIS report (the website tier for the
  // web scanner, the WordPress tier for the wp scanner) and for THIS site (paid-session.js).
  const meta = session.metadata && typeof session.metadata === 'object' ? session.metadata : {};
  const d = decidePaidSession({
    capability,
    session: { paid: session.payment_status === 'paid', tier: meta.tier, targetUrl: meta.target_url },
    target: { url },
  });
  return d.ok ? { access: 'granted', reason: 'paid' } : { access: 'denied', reason: d.reason || 'denied' };
}

/** One operator line for an unreadable provider reply: fixed words, the HTTP status and the
 *  provider's error type/code only (each cut to 40 safe characters); never the key, the id, the URL or the body. */
function logNotChecked(reason, session) {
  const safe = (v) => (typeof v === 'string' ? v.replace(/[^\w.-]/g, '').slice(0, 40) : '') || 'none';
  const e = session && typeof session === 'object' && session.error && typeof session.error === 'object' ? session.error : {};
  const status = session && typeof session.httpStatus === 'number' ? session.httpStatus : 'unknown';
  console.error(`[GateTest] full-report-auth: payment lookup not checked reason=${reason} http=${status} type=${safe(e.type)} code=${safe(e.code)}`);
}

/** Boolean form, fail CLOSED: only 'granted' is true; not_checked is false and never unlocks. */
async function resolveFullReportAccess(opts) {
  return (await resolveFullReportAccessState(opts)).access === 'granted';
}

// One OVERALL deadline from request start (a server that trickles bytes never trips
// an idle timeout), plus the same value as the socket idle timeout.
const STRIPE_LOOKUP_TIMEOUT_MS = 5000;
const STRIPE_MAX_BODY_BYTES = 256 * 1024;

/**
 * Real Stripe Checkout Session lookup, the ONE definition (the post-checkout
 * verify route imports it too). Injected as a default so tests can substitute a
 * fake. Bounded by the function itself, whoever calls it: one timer from request
 * start destroys the request and rejects at `timeoutMs` (cleared on every settle
 * path), the socket idle timeout is kept, the body is size-capped, one attempt,
 * no retries. Failure rejects with a generic Error ('timeout' | 'response too
 * large' | the transport error); Stripe's own error text is only ever returned
 * as the parsed body for the caller to read, never thrown.
 */
function defaultFetchStripeSession(sessionId, stripeSecretKey, timeoutMs = STRIPE_LOOKUP_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let deadline;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      fn(value);
    };
    const req = https.request(
      {
        hostname: 'api.stripe.com',
        port: 443,
        path: `/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
        method: 'GET',
        headers: { Authorization: `Bearer ${stripeSecretKey}` },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        let size = 0;
        const httpStatus = res.statusCode;
        // The status rides on the parsed body, non-enumerable, so callers can log it and nothing serialises it.
        const withStatus = (o) => { if (o && typeof o === 'object') Object.defineProperty(o, 'httpStatus', { value: httpStatus, enumerable: false }); return o; };
        res.on('data', (c) => {
          size += c.length;
          if (size > STRIPE_MAX_BODY_BYTES) { finish(reject, new Error('response too large')); req.destroy(); return; }
          chunks.push(c);
        });
        res.on('end', () => {
          try {
            finish(resolve, withStatus(JSON.parse(Buffer.concat(chunks).toString('utf-8'))));
          } catch {
            finish(resolve, withStatus({}));
          }
        });
        res.on('error', (e) => finish(reject, e));
        res.on('aborted', () => finish(reject, new Error('aborted')));
      }
    );
    deadline = setTimeout(() => { finish(reject, new Error('timeout')); req.destroy(); }, timeoutMs);
    req.on('timeout', () => { finish(reject, new Error('timeout')); req.destroy(); });
    req.on('error', (e) => finish(reject, e));
    req.end();
  });
}

/**
 * Bounded read-only GET of any Stripe object by API path (the paid scan routes look up a
 * Checkout Session AND its PaymentIntent). Same bounds as defaultFetchStripeSession: one
 * overall deadline, size cap, one attempt; rejects with a generic Error on timeout, an
 * oversized body or a transport error; resolves the parsed body ({} when unparseable) with
 * the HTTP status on a non-enumerable `httpStatus`. `path` must start with /v1/ and is
 * built by the caller from encoded ids.
 */
function defaultFetchStripeObject(path, stripeSecretKey, timeoutMs = STRIPE_LOOKUP_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let deadline;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      fn(value);
    };
    const req = https.request(
      { hostname: 'api.stripe.com', port: 443, path, method: 'GET', headers: { Authorization: `Bearer ${stripeSecretKey}` }, timeout: timeoutMs },
      (res) => {
        const chunks = [];
        let size = 0;
        const httpStatus = res.statusCode;
        const withStatus = (o) => { if (o && typeof o === 'object') Object.defineProperty(o, 'httpStatus', { value: httpStatus, enumerable: false }); return o; };
        res.on('data', (c) => {
          size += c.length;
          if (size > STRIPE_MAX_BODY_BYTES) { finish(reject, new Error('response too large')); req.destroy(); return; }
          chunks.push(c);
        });
        res.on('end', () => {
          try { finish(resolve, withStatus(JSON.parse(Buffer.concat(chunks).toString('utf-8')))); } catch { finish(resolve, withStatus({})); }
        });
        res.on('error', (e) => finish(reject, e));
        res.on('aborted', () => finish(reject, new Error('aborted')));
      }
    );
    deadline = setTimeout(() => { finish(reject, new Error('timeout')); req.destroy(); }, timeoutMs);
    req.on('timeout', () => { finish(reject, new Error('timeout')); req.destroy(); });
    req.on('error', (e) => finish(reject, e));
    req.end();
  });
}

module.exports = { resolveFullReportAccess, resolveFullReportAccessState, defaultFetchStripeSession, defaultFetchStripeObject, STRIPE_LOOKUP_TIMEOUT_MS };
