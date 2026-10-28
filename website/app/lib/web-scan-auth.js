'use strict';

/**
 * The per-request session auth every hosted URL scan accepts (GT-F.43;
 * Craig-authorized 2026-07-25, hosted half of the authed-crawl feature).
 *
 * ONE definition (Doctrine #4), imported by all four hosted URL-scan routes:
 * /api/web/scan, /api/web/scan/stream, /api/wp/scan and /api/wp/scan/stream.
 * Until GT-F.43 the validator lived inside /api/web/scan/route.ts and the
 * other three routes ignored `auth` entirely: an authed request silently
 * scanned the login wall and the customer read the report as covering their
 * logged-in pages.
 *
 * The invariants, all of them enforced here or by the engine:
 *   - malformed auth is refused (HTTP 400), never silently dropped;
 *   - at most AUTH_MAX_HEADERS headers, each value at most AUTH_MAX_VALUE_LEN
 *     characters, no CR/LF (header injection);
 *   - the values are per-request only: never stored, never logged, never
 *     echoed back (callers send only the boolean `authenticatedScan`);
 *   - same-origin gating happens engine-side (src/modules/live-crawler-auth.js
 *     and url-prober's authHeaders): the token only reaches the scan target.
 */

const AUTH_MAX_HEADERS = 10;
const AUTH_MAX_VALUE_LEN = 4096;
const AUTH_HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;

/**
 * Validate + sanitize the optional auth block. Returns null when absent
 * (the anonymous/free scan, unchanged), a sanitized copy when valid, or an
 * { error } when malformed. Malformed auth must 400 rather than silently
 * scan unauthenticated.
 *
 * @param {unknown} auth
 * @returns {{ headers?: Record<string, string>, cookie?: string } | { error: string } | null}
 */
function sanitizeAuth(auth) {
  if (auth === undefined || auth === null) return null;
  if (typeof auth !== 'object' || Array.isArray(auth)) return { error: 'auth must be an object' };
  const out = {};

  if (auth.headers !== undefined) {
    if (typeof auth.headers !== 'object' || auth.headers === null || Array.isArray(auth.headers)) {
      return { error: 'auth.headers must be an object of header name → value' };
    }
    const entries = Object.entries(auth.headers);
    if (entries.length > AUTH_MAX_HEADERS) return { error: `auth.headers: at most ${AUTH_MAX_HEADERS} headers` };
    const headers = {};
    for (const [name, value] of entries) {
      if (!AUTH_HEADER_NAME_RE.test(name)) return { error: `auth.headers: invalid header name "${name.slice(0, 40)}"` };
      if (typeof value !== 'string' || value.length === 0 || value.length > AUTH_MAX_VALUE_LEN || /[\r\n]/.test(value)) {
        return { error: `auth.headers: invalid value for "${name}"` };
      }
      headers[name] = value;
    }
    if (Object.keys(headers).length > 0) out.headers = headers;
  }

  if (auth.cookie !== undefined) {
    if (typeof auth.cookie !== 'string' || auth.cookie.length === 0 || auth.cookie.length > AUTH_MAX_VALUE_LEN || /[\r\n]/.test(auth.cookie)) {
      return { error: 'auth.cookie must be a non-empty single-line string' };
    }
    out.cookie = auth.cookie;
  }

  return out.headers || out.cookie ? out : null;
}

module.exports = { sanitizeAuth, AUTH_MAX_HEADERS, AUTH_MAX_VALUE_LEN, AUTH_HEADER_NAME_RE };
