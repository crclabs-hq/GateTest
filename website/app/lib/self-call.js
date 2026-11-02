/**
 * Server-side self-calls (a route calling another route of this same platform).
 *
 * Two rules, one definition each (Doctrine 4):
 *   1. WHERE: the platform's own origin from site-url.js, never the request's Host. With no base
 *      URL configured outside production, the default is the PRODUCTION origin, and a developer's
 *      run must not silently call production: that is "not configured", reported, not guessed.
 *   2. WHAT: only an allow-list of headers is forwarded. Cookies (the session and admin cookies)
 *      go only when the target origin is the origin the request came in on; to any other origin
 *      they are dropped. Everything else (Host, Content-Length, hop-by-hop, internal-caller
 *      markers) is never forwarded.
 */

const { resolveSiteUrl } = require('./site-url');

/** Headers the inner route reads to identify and limit the caller, and nothing else. */
const FORWARDED_HEADERS = new Set([
  'accept', 'accept-language', 'user-agent',
  'x-admin-token', 'origin', 'referer', 'sec-fetch-site',
  'x-forwarded-for', 'x-real-ip', 'x-forwarded-proto',
]);

function configured(env) {
  return Boolean(
    (env.NEXT_PUBLIC_BASE_URL && String(env.NEXT_PUBLIC_BASE_URL).trim())
    || (env.GATETEST_PUBLIC_BASE_URL && String(env.GATETEST_PUBLIC_BASE_URL).trim()),
  );
}

/**
 * @param {Record<string, string|undefined>} [env]
 * @returns {{ ok: true, origin: string } | { ok: false, reason: 'not-configured' }}
 */
function selfCallOrigin(env = process.env) {
  if (configured(env) || env.NODE_ENV === 'production') return { ok: true, origin: resolveSiteUrl(env) };
  return { ok: false, reason: 'not-configured' };
}

/**
 * @param {Headers | { entries(): Iterable<[string, string]> }} incoming
 * @param {{ targetOrigin: string, requestOrigin: string }} where
 * @returns {Record<string, string>}
 */
function forwardHeaders(incoming, { targetOrigin, requestOrigin }) {
  const out = {};
  const sameOrigin = Boolean(targetOrigin) && targetOrigin === requestOrigin;
  for (const [name, value] of incoming.entries()) {
    const key = name.toLowerCase();
    if (FORWARDED_HEADERS.has(key) || (key === 'cookie' && sameOrigin)) out[key] = value;
  }
  return out;
}

module.exports = { selfCallOrigin, forwardHeaders, FORWARDED_HEADERS };
