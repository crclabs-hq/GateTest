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
 * Decide whether a scan request may receive the full (unpaywalled) report.
 * NEVER derives true from anything the caller merely asserts — `isAdmin`
 * must come from a verified admin check, and `sessionId` is only trusted
 * once `fetchStripeSession` confirms Stripe itself says payment_status
 * is "paid".
 *
 * @param {object} opts
 * @param {boolean} opts.isAdmin
 * @param {string|undefined} opts.sessionId
 * @param {string} opts.stripeSecretKey
 * @param {(sessionId: string, stripeSecretKey: string) => Promise<{payment_status?: string, metadata?: Record<string,string>}>} opts.fetchStripeSession
 * @param {'full_report_web'|'full_report_wp'|undefined} opts.capability  which report the request is for
 * @param {string|undefined} opts.url  the site the request scans
 * @returns {Promise<boolean>}
 */
async function resolveFullReportAccess({ isAdmin, sessionId, stripeSecretKey, fetchStripeSession, capability, url }) {
  if (isAdmin) return true;

  if (!sessionId || typeof sessionId !== 'string' || !stripeSecretKey) {
    return false;
  }

  try {
    const session = await fetchStripeSession(sessionId, stripeSecretKey);
    if (!session) return false;
    // Paid is not enough: the session must be for THIS report (the website tier for the
    // web scanner, the WordPress tier for the wp scanner) and for THIS site (paid-session.js).
    const meta = session.metadata && typeof session.metadata === 'object' ? session.metadata : {};
    return decidePaidSession({
      capability,
      session: { paid: session.payment_status === 'paid', tier: meta.tier, targetUrl: meta.target_url },
      target: { url },
    }).ok;
  } catch (err) {
    // Fail closed — an unverifiable payment claim is treated as no payment.
    console.error('[GateTest] full-report-auth: Stripe session lookup failed:', err);
    return false;
  }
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
        res.on('data', (c) => {
          size += c.length;
          if (size > STRIPE_MAX_BODY_BYTES) { finish(reject, new Error('response too large')); req.destroy(); return; }
          chunks.push(c);
        });
        res.on('end', () => {
          try {
            finish(resolve, JSON.parse(Buffer.concat(chunks).toString('utf-8')));
          } catch {
            finish(resolve, {});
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

module.exports = { resolveFullReportAccess, defaultFetchStripeSession, STRIPE_LOOKUP_TIMEOUT_MS };
