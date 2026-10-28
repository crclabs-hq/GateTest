'use strict';

/**
 * The redirect chain /api/scan/nuclear reports for a caller-supplied URL.
 *
 * It used to follow an attacker's `Location` headers with raw http.request for up
 * to 5 hops, with no check on where they led. Each hop now goes through the one
 * SSRF-validated fetch (src/core/guarded-fetch.js, `follow: false`: validate the
 * hop, send one HEAD, read the answer), so a public URL that 302s to 127.0.0.1 or
 * 169.254.169.254 is never requested.
 *
 * Returns `{ chain, blocked }`. `chain` is the URLs that were requested, in order.
 * `blocked` is null, or `{ reason }` when the next hop was refused: that URL is NOT in
 * `chain` and is not echoed (the caller reports "not checked", never "no redirect").
 */

const { guardedFetch } = require('./guarded-fetch');

const HOP_TIMEOUT_MS = 8000;

/**
 * @param {string} url
 * @param {{ maxHops?: number, fetchImpl?: Function, dnsAdapter?: object, validate?: Function }} [opts]
 * @returns {Promise<{ chain: string[], blocked: ({ reason: string } | null) }>}
 */
async function traceRedirects(url, opts = {}) {
  const maxHops = opts.maxHops || 5;
  const chain = [url];
  let current = url;
  for (let i = 0; i < maxHops; i += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HOP_TIMEOUT_MS);
    try {
      const { response } = await guardedFetch(current, {
        method: 'HEAD',
        signal: controller.signal,
        headers: { 'User-Agent': 'GateTest/NuclearScan' },
      }, { follow: false, fetchImpl: opts.fetchImpl, dnsAdapter: opts.dnsAdapter, validate: opts.validate });
      const location = response.headers && typeof response.headers.get === 'function' ? response.headers.get('location') : null;
      try { if (response.body) await response.body.cancel(); } catch { /* error-ok: HEAD has no body to read */ }
      if (response.status >= 300 && response.status < 400 && location) {
        current = new URL(location, current).href;
        chain.push(current);
      } else break;
    } catch (err) {
      if (err && err.blocked) {
        if (chain.length > 1) chain.pop();
        return { chain, blocked: { reason: err.reason } };
      }
      break; // error-ok: an unreachable hop ends the trace; the chain so far is the answer
    } finally {
      clearTimeout(timer);
    }
  }
  return { chain, blocked: null };
}

module.exports = { traceRedirects };
