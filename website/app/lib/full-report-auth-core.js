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

const STRIPE_LOOKUP_TIMEOUT_MS = 5000;
const STRIPE_MAX_BODY_BYTES = 256 * 1024;

/**
 * Real Stripe Checkout Session lookup, the ONE definition (the post-checkout
 * verify route imports it too). Injected as a default so tests can substitute a
 * fake. Bounded: a socket timeout DESTROYS the request, the body is size-capped,
 * there is one attempt and no retries. Failure rejects with a generic Error
 * ('timeout' | 'response too large' | the transport code); Stripe's own error
 * text is never thrown, only returned as the parsed body the caller reads.
 */
function defaultFetchStripeSession(sessionId, stripeSecretKey, timeoutMs = STRIPE_LOOKUP_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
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
          if (size > STRIPE_MAX_BODY_BYTES) { req.destroy(new Error('response too large')); return; }
          chunks.push(c);
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
          } catch {
            resolve({});
          }
        });
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

module.exports = { resolveFullReportAccess, defaultFetchStripeSession, STRIPE_LOOKUP_TIMEOUT_MS };
