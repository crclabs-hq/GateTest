'use strict';
/**
 * Operator AI gateway URL validation, liveness probe, and endpoint resolver —
 * ONE definition used by `website/app/lib/secrets/liveness.js` (Doctrine #4).
 *
 * Security invariants:
 *   - Allows `https:` gateways or loopback-only `http:` bridges
 *     (`127.0.0.1`, `localhost`, `[::1]`).
 *   - Fails closed (`null`) on control characters, query (`?`), fragment (`#`),
 *     embedded userinfo (`@` in authority), malformed URLs, non-loopback `http:`,
 *     cloud-metadata hosts/IPs, internal service mesh (`10.77.0.0/24` in all
 *     spellings), and unspecified addresses (`0.0.0.0`, `[::]`).
 */

const { isMetadataHost, isInternalMeshAddress } = require('../src/core/ssrf-guard');

function hasControlChars(s) {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';
}

function isUnspecifiedHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === '0.0.0.0' || h === '::';
}

/**
 * Validate an operator `AI_BASE_URL` and join a fixed `/v1/<suffix>` path
 * (e.g. `'models'` or `'chat/completions'`). Returns `null` on any unsafe or
 * malformed input.
 *
 * @param {string | undefined | null} rawBaseUrl
 * @param {string} suffix  route under `/v1/`, without leading slash
 * @returns {string | null}
 */
function buildAiGatewayUrl(rawBaseUrl, suffix) {
  if (typeof rawBaseUrl !== 'string') return null;
  if (hasControlChars(rawBaseUrl)) return null;
  const trimmed = rawBaseUrl.trim();
  if (!trimmed || trimmed.includes('?') || trimmed.includes('#')) return null;
  const schemeEnd = trimmed.indexOf('://');
  if (schemeEnd < 0) return null;
  const afterScheme = trimmed.slice(schemeEnd + 3);
  const slashIdx = afterScheme.indexOf('/');
  const authority = slashIdx < 0 ? afterScheme : afterScheme.slice(0, slashIdx);
  if (!authority || authority.includes('@')) return null;

  let u;
  try {
    u = new URL(trimmed.replace(/\/+$/, ''));
  } catch {
    return null;
  }
  if (u.username || u.password || u.search || u.hash) return null;
  const hostNoDot = u.hostname.replace(/\.+$/, '');
  if (isMetadataHost(hostNoDot) || isInternalMeshAddress(hostNoDot) || isUnspecifiedHost(hostNoDot)) {
    return null;
  }
  const schemeOk = u.protocol === 'https:' || (u.protocol === 'http:' && isLoopbackHost(u.hostname));
  if (!schemeOk) return null;

  const cleanPath = u.pathname.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
  const cleanSuffix = String(suffix || '').replace(/^\/+/, '');
  u.pathname = /\/v1$/i.test(cleanPath)
    ? `${cleanPath}/${cleanSuffix}`
    : `${cleanPath}/v1/${cleanSuffix}`;
  return u.toString();
}

/** Free read-only `/v1/models` URL for liveness checks, or `null` if unsafe. */
function aiGatewayModelsUrl(rawBaseUrl) {
  return buildAiGatewayUrl(rawBaseUrl, 'models');
}

/** Free read-only `GET /v1/models` liveness probe for `AI_BASE_URL` with `redirect: 'error'`. */
async function probeAiGateway(ctx, verdict) {
  const base = ctx.get('AI_BASE_URL');
  if (!base) return 'cannot-tell';
  const url = aiGatewayModelsUrl(base);
  if (!url) return 'dead';
  const key = ctx.get('AI_API_KEY');
  const headers = key ? { Authorization: `Bearer ${key}`, Accept: 'application/json' } : { Accept: 'application/json' };
  const res = await ctx.fetch(url, { headers, redirect: 'error' });
  return res ? verdict(res.status) : 'cannot-tell';
}

module.exports = {
  isLoopbackHost,
  buildAiGatewayUrl,
  aiGatewayModelsUrl,
  probeAiGateway,
};
