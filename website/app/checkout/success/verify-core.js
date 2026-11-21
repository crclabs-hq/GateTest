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

const https = require('node:https');

// Stripe's documented session id: cs_test_ / cs_live_ then alphanumerics. 8-200
// chars bounds the length; nothing else (slashes, dots, query) can reach the URL.
const SESSION_ID = /^cs_(test|live)_[A-Za-z0-9]{8,200}$/;
// The page waits 15 s for this route; the lookup gets 5 s so the page always
// hears our "could not verify" 503 before its own abort. One attempt, no retries.
const LOOKUP_TIMEOUT_MS = 5000;
const MAX_BODY_BYTES = 256 * 1024;

// Per-client limit across ids (stops id enumeration): the page makes one request
// per load plus one per "Check again" click, so a customer needs a handful a
// minute; 20 leaves room for reloads and a shared office address.
const PER_CLIENT_LIMIT = { windowMs: 60_000, maxRequests: 20 };
// One ceiling for the whole route (protects our Stripe API quota, which allows
// ~100 reads/s): 300/min is 5/s, far below that and far above real checkout traffic.
const GLOBAL_LIMIT = { windowMs: 60_000, maxRequests: 300 };
const GLOBAL_KEY = 'checkout-verify-global';
const NO_STORE = { 'Cache-Control': 'no-store' };

/**
 * One bounded GET of a Checkout Session. A socket timeout destroys the request
 * (a Promise.race alone would leave it open); the body is size-capped; any
 * transport failure rejects and the caller says "not checked".
 */
function fetchStripeSessionBounded(sessionId, stripeSecretKey, timeoutMs = LOOKUP_TIMEOUT_MS) {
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
          if (size > MAX_BODY_BYTES) { req.destroy(new Error('response too large')); return; }
          chunks.push(c);
        });
        res.on('end', () => {
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8'))); } catch { resolve({}); }
        });
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}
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
async function verifyCheckoutSession({ sessionId, stripeSecretKey, fetchStripeSession = fetchStripeSessionBounded, timeoutMs = LOOKUP_TIMEOUT_MS }) {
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

const retryAfterOf = (r) => String(Math.max(1, Math.ceil((r.resetMs || 1000) / 1000)));

function limited(check) {
  if (check.failedClosed) return { status: 503, body: { state: 'not_checked' }, headers: { ...NO_STORE, 'Retry-After': '5' } };
  const retryAfter = retryAfterOf(check);
  return { status: 429, body: { state: 'rate_limited', retryAfter: Number(retryAfter) }, headers: { ...NO_STORE, 'Retry-After': retryAfter } };
}

/**
 * The whole route, as a function of its collaborators (so tests drive it with
 * fakes, and the route file only wires the real ones).
 * Order: validate id (400, nothing counted, no Stripe call) -> per-client limit
 * -> global limit -> lookup. A limiter store that cannot count answers 503
 * (failMode "closed" on both limiters), never an unmetered lookup.
 *
 * @param {{sessionId: unknown, req: any, clientLimiter: any, globalLimiter: any, stripeSecretKey: string, fetchStripeSession?: Function, timeoutMs?: number}} o
 * @returns {Promise<{status: number, body: object, headers: Record<string,string>}>}
 */
async function handleVerifyRequest({ sessionId, req, clientLimiter, globalLimiter, stripeSecretKey, fetchStripeSession, timeoutMs }) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) {
    return { status: 400, body: { state: 'not_found' }, headers: NO_STORE };
  }
  const client = await clientLimiter.guard(req);
  if (!client.allowed) {
    const retryAfter = client.headers && client.headers['Retry-After'];
    return client.status === 503
      ? limited({ failedClosed: true })
      : limited({ resetMs: Number(retryAfter) * 1000 });
  }
  const global = await globalLimiter.limiter.check(GLOBAL_KEY);
  if (!global.allowed) return limited(global);
  const result = await verifyCheckoutSession({ sessionId, stripeSecretKey, fetchStripeSession, timeoutMs });
  // not_checked is "could not verify just now": a 503 so nothing treats it as an answer.
  if (result.state === 'not_checked') return { status: 503, body: { state: 'not_checked' }, headers: { ...NO_STORE, 'Retry-After': '5' } };
  return { status: 200, body: result, headers: NO_STORE };
}

module.exports = {
  verifyCheckoutSession, handleVerifyRequest, fetchStripeSessionBounded,
  SESSION_ID, LOOKUP_TIMEOUT_MS, PER_CLIENT_LIMIT, GLOBAL_LIMIT,
};
