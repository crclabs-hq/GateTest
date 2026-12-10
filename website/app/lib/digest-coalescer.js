'use strict';
/** Digest delivery (GT-C.27): the pure coalescer lives in src/core/digest-coalesce.js; the only egress is postJson. */

const core = require('../../../src/core/digest-coalesce.js');
const { guardedFetch, GuardedFetchError } = require('./guarded-fetch');

/** POST one JSON payload (the only egress): guardedFetch, no redirects; errors never carry the URL or token. */
async function postJson(url, payload, headers = {}, opts = {}) {
  if (!/^https:\/\//i.test(String(url || '').trim())) return { ok: false, error: 'destination must be https' };
  try {
    const { response } = await guardedFetch(String(url).trim(), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    }, { follow: false, ...(opts.guard || {}) });
    return response.status >= 200 && response.status < 300 ? { ok: true } : { ok: false, error: `destination answered ${response.status}` };
  } catch (e) {
    if (e instanceof GuardedFetchError) return { ok: false, error: "destination refused" };
    return { ok: false, error: e && e.name === 'TimeoutError' ? 'timeout' : 'request failed' };
  }
}

module.exports = { ...core, postJson };
