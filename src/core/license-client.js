'use strict';

/**
 * The client of the one licence verifier, POST {apiBaseUrl}/api/v1/license/verify
 * (ADR-011). A key goes out in the Authorization header and nowhere else: it is
 * never logged, never echoed, never put in a message in full (`maskKey`).
 *
 * Three states, never a silent pass (Doctrine 1):
 *   { ok: true,  entitlements }          the verifier accepted the key
 *   { ok: false, reason: 'key rejected' } the verifier said 401 / 403
 *   { ok: false, reason: 'not checked: <why>' } no answer (network, timeout,
 *        server error, unreadable body): the licence could not be established
 */

const { apiBaseUrl } = require('./site-url');

const VERIFY_PATH = '/api/v1/license/verify';
const DEFAULT_TIMEOUT_MS = 5000;

/** `gt…` plus the last four characters, or a placeholder for a key too short to show. */
function maskKey(key) {
  const s = typeof key === 'string' ? key.trim() : '';
  return s.length > 8 ? `gt…${s.slice(-4)}` : 'gt…';
}

function notChecked(why) {
  return { ok: false, reason: `not checked: ${why}` };
}

/**
 * @param {string} key a GATETEST_API_KEY value
 * @param {{ fetch?: Function, baseUrl?: string, timeoutMs?: number }} [opts]
 * @returns {Promise<{ ok: true, entitlements: string[], org: string|null, expiresAt: string|null } | { ok: false, reason: string }>}
 */
async function verify(key, opts = {}) {
  const k = typeof key === 'string' ? key.trim() : '';
  if (!k) return notChecked('no key supplied');
  const doFetch = opts.fetch || globalThis.fetch;
  if (typeof doFetch !== 'function') return notChecked('this runtime has no fetch');
  const baseUrl = opts.baseUrl || apiBaseUrl();
  const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await doFetch(`${baseUrl}${VERIFY_PATH}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${k}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: '{}',
      signal: controller.signal,
    });
    if (res.status === 401 || res.status === 403) return { ok: false, reason: 'key rejected' };
    if (res.status !== 200) return notChecked(`the licence service answered ${res.status} for ${maskKey(k)}`);
    let body;
    try {
      body = await res.json();
    } catch { // error-ok — an unreadable body is reported as not checked below
      return notChecked('the licence service sent an unreadable answer');
    }
    if (!body || !Array.isArray(body.entitlements)) return notChecked('the licence service sent an unreadable answer');
    return {
      ok: true,
      entitlements: body.entitlements.filter((e) => typeof e === 'string'),
      org: typeof body.org === 'string' ? body.org : null,
      expiresAt: typeof body.expiresAt === 'string' ? body.expiresAt : null,
    };
  } catch (err) {
    const why = err && err.name === 'AbortError' ? `the licence service did not answer in ${timeoutMs}ms` : 'the licence service could not be reached';
    return notChecked(why);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { verify, maskKey, VERIFY_PATH, DEFAULT_TIMEOUT_MS };
