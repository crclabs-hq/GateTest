/**
 * Server-side self-calls (a route calling another route of this same platform).
 *
 * Two rules, one definition each (Doctrine 4):
 *   1. WHERE: the platform's own origin from site-url.js, never the request's Host. With no base
 *      URL configured outside production, the default is the PRODUCTION origin, and a developer's
 *      run must not silently call production: that is "not configured", reported, not guessed.
 *   2. WHAT: only an allow-list of headers is forwarded: the identity headers the inner route reads
 *      (cookies, the MCP key headers from mcp-remote-core KEY_HEADERS, the admin token) and the
 *      caller-network headers its limiter reads. Authorization only when it is a gtmcp_ bearer.
 *      Everything else (Host, Content-Length, hop-by-hop, internal-caller markers) is never forwarded.
 */

const { resolveSiteUrl } = require('./site-url');
const { KEY_HEADERS } = require('./mcp-remote-core.cjs');
const { CLIENT_ADDRESS_HEADERS } = require('../../../lib/client-ip');

/** Headers the inner route reads to identify and limit the caller, and nothing else. */
const FORWARDED_HEADERS = new Set([
  'accept', 'accept-language', 'user-agent',
  'x-admin-token', 'origin', 'referer', 'sec-fetch-site',
  'x-forwarded-proto', // the same-origin check (csrfOk) reads the scheme
  ...CLIENT_ADDRESS_HEADERS,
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

/** A hosted-MCP bearer (`gtmcp_...`). Any other Authorization value is some other credential: not ours to forward. */
const MCP_BEARER = /^Bearer\s+gtmcp_/i;

/**
 * @param {Headers | { entries(): Iterable<[string, string]> }} incoming
 * @returns {Record<string, string>}
 *
 * Cookies go with the call because the only origin a self-call ever targets is the configured
 * one (selfCallOrigin), which is us: they travel back to the server that issued them. Nothing
 * here looks at req.url or the Host header, which behind the proxy is http:// or the interior address.
 */
function forwardHeaders(incoming) {
  const out = {};
  for (const [name, value] of incoming.entries()) {
    const key = name.toLowerCase();
    if (key === 'authorization') {
      if (MCP_BEARER.test(value)) out[key] = value;
    } else if (FORWARDED_HEADERS.has(key) || KEY_HEADERS.includes(key) || key === 'cookie') {
      out[key] = value;
    }
  }
  return out;
}

module.exports = { selfCallOrigin, forwardHeaders, FORWARDED_HEADERS };
