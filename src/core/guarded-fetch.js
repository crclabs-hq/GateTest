'use strict';

/**
 * guardedFetch: THE way the hosted scan fetches a URL a customer supplied.
 *
 * `fetch(url, { redirect: 'follow' })` validates nothing after the first hop:
 * a public URL that answers `302 Location: http://169.254.169.254/latest/meta-data/`
 * (or `http://127.0.0.1:...`, or `http://[::1]/`) would be fetched from the
 * production box. The route-level `resolveAndValidateUrl` only ever saw the
 * first URL.
 *
 * So this helper follows redirects itself (`redirect: 'manual'`) and runs the
 * ONE existing validator (src/core/ssrf-guard.js `resolveAndValidateUrl`: scheme,
 * hostname shape, DNS, every resolved address against the private / loopback /
 * link-local / metadata / IPv6 ranges) on EVERY hop, the first included, before
 * a request for it is sent. It also:
 *
 *   - refuses any scheme but http(s) on a redirect (`file:`, `ftp:`, `gopher:`...);
 *   - stops after `maxRedirects` (5) hops, so a loop cannot run for ever;
 *   - drops everything the caller set that could carry a credential (Authorization,
 *     Cookie, X-Api-Key, a `--crawl-header` of any name) the moment a redirect
 *     leaves the origin the request started on, and never puts it back;
 *   - turns a 303 (and a POSTed 301/302) into a body-less GET, as fetch does.
 *
 * It throws `GuardedFetchError` (never returns a half-answer): `.reason` is the
 * validator's reason, `unsupported-protocol`, `too-many-redirects` or
 * `invalid-url`; `.blocked` is true when the address was refused; `.hop` is the
 * hop that was refused (0 is the URL the caller gave).
 *
 * `allowPrivateNetwork: true` is the explicit opt-out for an operator pointing
 * the CLI at their own machine (`gatetest --crawl http://localhost:3000`): the
 * address validator is skipped; the scheme check, the hop cap and the credential
 * stripping still apply. Hosted scans never set it; it is the caller's job to
 * pass `!hosted`.
 *
 * DNS rebinding: the validator resolves the name, then fetch() resolves it again
 * to connect. Node's fetch has no per-request `lookup` hook (that needs an undici
 * Agent, a dependency we do not have), so a name that answers public to the check
 * and private to the connect, inside that window, is not closed here. The
 * node:http / node:net fetchers close it with `guardedLookup` (ssrf-guard.js).
 *
 * `follow: false` validates the URL, sends ONE request and returns the answer even when it is a
 * redirect (a tracer that reports each hop calls it once per hop).
 *
 * Injection (tests only; production passes none): `fetchImpl`, `dnsAdapter`
 * (the validator's `_dnsAdapter`), `validate` (replaces the validator).
 */

const { resolveAndValidateUrl } = require('./ssrf-guard');

const DEFAULT_MAX_REDIRECTS = 5;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** Headers that carry no credential, so they may follow a redirect to another origin. */
const CROSS_ORIGIN_HEADERS = new Set(['user-agent', 'accept', 'accept-language', 'accept-encoding', 'range']);

class GuardedFetchError extends Error {
  constructor(reason, { url, hop, blocked }) {
    super(`refused to fetch (${reason}) at hop ${hop}`);
    this.name = 'GuardedFetchError';
    this.reason = reason;
    this.url = url;
    this.hop = hop;
    this.blocked = blocked === true;
  }
}

/** Headers as a plain object. A plain object keeps the caller's own spelling of each name. */
function toPlainHeaders(headers) {
  if (!headers) return {};
  if (Object.getPrototypeOf(headers) === Object.prototype) return { ...headers };
  const out = {};
  for (const [k, v] of new globalThis.Headers(headers)) out[k] = v;
  return out;
}

function withoutCredentials(headers) {
  const out = {};
  for (const [k, v] of Object.entries(headers)) if (CROSS_ORIGIN_HEADERS.has(k.toLowerCase())) out[k] = v;
  return out;
}

/** Free the socket of a redirect response whose body nobody will read. */
async function discard(response) {
  try { if (response && response.body && !response.bodyUsed) await response.body.cancel(); } catch { /* error-ok: releasing a body we are not going to read */ }
}

function parseHttpUrl(href, hop) {
  let parsed;
  try { parsed = new URL(href); } catch { throw new GuardedFetchError('invalid-url', { url: href, hop }); }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new GuardedFetchError('unsupported-protocol', { url: href, hop, blocked: true });
  }
  return parsed;
}

/** The method and body a redirect carries on, per the fetch standard. */
function nextRequest(status, method, body) {
  const toGet = status === 303 ? method !== 'GET' && method !== 'HEAD' : (status === 301 || status === 302) && method === 'POST';
  return toGet ? { method: 'GET', body: undefined, dropBody: true } : { method, body, dropBody: false };
}

/**
 * @param {string} url
 * @param {RequestInit} [init]
 * @param {{ maxRedirects?: number, follow?: boolean, allowPrivateNetwork?: boolean, fetchImpl?: Function, dnsAdapter?: object, validate?: (url: string) => Promise<{ ok: boolean, reason?: string }> }} [opts]
 * @returns {Promise<{ response: Response, url: string, hops: number }>} `url` is the URL the answer came from (after redirects)
 * @throws {GuardedFetchError}
 */
async function guardedFetch(url, init = {}, opts = {}) {
  const fetchImpl = opts.fetchImpl || fetch;
  const maxRedirects = Number.isInteger(opts.maxRedirects) && opts.maxRedirects >= 0 ? opts.maxRedirects : DEFAULT_MAX_REDIRECTS;
  const validate = opts.allowPrivateNetwork === true
    ? async () => ({ ok: true })
    : opts.validate || ((u) => resolveAndValidateUrl(u, opts.dnsAdapter ? { _dnsAdapter: opts.dnsAdapter } : {}));

  const startOrigin = parseHttpUrl(url, 0).origin;
  let current = url;
  let method = String(init.method || 'GET').toUpperCase();
  let body = init.body;
  let headers = toPlainHeaders(init.headers);
  for (let hop = 0; ; hop += 1) {
    const verdict = await validate(current);
    if (!verdict || verdict.ok !== true) {
      throw new GuardedFetchError((verdict && verdict.reason) || 'blocked', { url: current, hop, blocked: true });
    }
    const response = await fetchImpl(current, { ...init, method, body, headers, redirect: 'manual' });
    const location = REDIRECT_STATUSES.has(response && response.status) && response.headers && typeof response.headers.get === 'function'
      ? response.headers.get('location')
      : null;
    if (!location || opts.follow === false) return { response, url: current, hops: hop };

    let next;
    try { next = new URL(location, current); } catch { return { response, url: current, hops: hop }; }
    await discard(response);
    if (hop >= maxRedirects) throw new GuardedFetchError('too-many-redirects', { url: next.href, hop: hop + 1 });
    parseHttpUrl(next.href, hop + 1);

    const carry = nextRequest(response.status, method, body);
    method = carry.method;
    body = carry.body;
    if (carry.dropBody) {
      headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !k.toLowerCase().startsWith('content-')));
    }
    if (next.origin !== startOrigin) headers = withoutCredentials(headers);
    current = next.href;
  }
}

module.exports = { guardedFetch, GuardedFetchError, DEFAULT_MAX_REDIRECTS };
