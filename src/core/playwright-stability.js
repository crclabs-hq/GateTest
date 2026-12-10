/**
 * Playwright stability helpers (Manifest item #10).
 *
 * Wraps page.goto in a deterministic 3-strike retry loop and installs
 * page.route stubs that intercept third-party tracking / analytics
 * scripts so they can't destabilise the headless browser run with
 * flaky DNS, 504s, or unhandled console noise.
 *
 * Why this lives here:
 *   chaos.js, runtime-errors.js, and live-crawler-browser-engine.js
 *   all run Playwright and all hit the same flakiness shapes. Centralising
 *   stops the same retry logic being copy-pasted into three modules and
 *   drifting.
 *
 * Public API:
 *   stableGoto(page, url, opts)        — 3-strike navigation with backoff
 *   withPageTimeout(task, ms, label)   — bounded deadline wrapper for page calls
 *   installThirdPartyStubs(page, opts) — route-block tracking + analytics
 *   stabilisedContext(browser, opts)   — context + stubs installed
 *
 * RESILIENCE: never throws on stub-installation failure (best-effort).
 * stableGoto throws after the final retry exhausts — callers wrap.
 */

'use strict';

const { guardBrowser } = require('./ssrf-guard');

const DEFAULT_RETRIES = 3;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_PAGE_CALL_TIMEOUT_MS = 10_000;
const MAX_PAGE_CALL_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_BACKOFF_MS = 500;
const NON_RETRYABLE_NAVIGATION_RE = /ERR_NAME_NOT_RESOLVED|ERR_BLOCKED_BY_CLIENT|ERR_INVALID_URL|ERR_CERT_|ERR_DISALLOWED_URL_SCHEME/i;
const TRANSPARENT_GIF_1X1 = Buffer.from('R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==', 'base64');
const STUB_FALLBACK = { status: 204, body: '', headers: { 'content-type': 'text/plain' } };
const JSON_STUB = Object.freeze({ status: 200, contentType: 'application/json', body: '{}' });
const STUB_BY_TYPE = new Map([
  ['image', { status: 200, contentType: 'image/gif', body: TRANSPARENT_GIF_1X1 }],
  ['document', { status: 200, contentType: 'text/html', body: '' }],
  ['script', { status: 200, contentType: 'application/javascript', body: '' }],
  ['stylesheet', { status: 200, contentType: 'text/css', body: '' }],
  ['fetch', JSON_STUB],
  ['xhr', JSON_STUB],
]);

// ---------------------------------------------------------------------------
// Third-party patterns — block requests to known tracking domains and
// known noisy script paths. Customers don't pay for us to ping Google.
// ---------------------------------------------------------------------------

const THIRD_PARTY_HOSTS = [
  // Analytics
  'google-analytics.com', 'googletagmanager.com', 'analytics.google.com',
  'segment.io', 'segment.com', 'cdn.segment.io', 'api.segment.io',
  'amplitude.com', 'api.amplitude.com',
  'mixpanel.com', 'api.mixpanel.com',
  'heap.io', 'heapanalytics.com',
  'hotjar.com', 'static.hotjar.com',
  'fullstory.com', 'rs.fullstory.com',
  'logrocket.com', 'cdn.logrocket.io',
  // Ads + pixels
  'doubleclick.net', 'googlesyndication.com', 'googleadservices.com',
  'facebook.net', 'connect.facebook.net',
  'twitter.com/i/adsct', 'analytics.twitter.com',
  'linkedin.com/li/track',
  'bat.bing.com',
  // Error trackers (we want our OWN error capture, not Sentry's)
  'sentry.io', 'browser.sentry-cdn.com',
  'bugsnag.com', 'd2wy8f7a9ursnm.cloudfront.net',
  'rollbar.com',
  // Misc noisy
  'intercom.io', 'intercom-cdn.com',
  'drift.com',
  'crisp.chat',
  'tawk.to',
];

// ---------------------------------------------------------------------------
// Pattern matching
// ---------------------------------------------------------------------------

function matchesHost(host, target) {
  return host === target || host.endsWith(`.${target}`);
}

function extractTargetHost(opts) {
  const raw = opts && typeof opts === 'object' ? (opts.targetHost || opts.targetUrl || opts.targetOrigin) : opts;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const s = raw.trim();
  try {
    return new URL(s.includes('://') ? s : `https://${s}`).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

function isFirstPartyForTarget(reqHost, targetHost, matchedEntries) {
  if (!targetHost) return false;
  if (matchesHost(reqHost, targetHost) || matchesHost(targetHost, reqHost)) return true;
  if (targetHost.startsWith('www.') && targetHost.indexOf('.', 4) !== -1 && matchesHost(reqHost, targetHost.slice(4))) return true;
  return matchedEntries.some((e) => {
    const slash = e.indexOf('/');
    return matchesHost(targetHost, slash === -1 ? e : e.slice(0, slash));
  });
}

function isMainFrameNavigation(req) {
  if (!req) return false;
  let frame = null;
  if (typeof req.frame === 'function') {
    try { frame = req.frame(); } catch { frame = null; }
  }
  if (frame && typeof frame.parentFrame === 'function' && frame.parentFrame()) return false;
  return (typeof req.isNavigationRequest === 'function' && req.isNavigationRequest())
    || (typeof req.resourceType === 'function' && req.resourceType() === 'document');
}

function isThirdPartyUrl(url, opts) {
  if (typeof url !== 'string') return false;
  let parsed;
  try { parsed = new URL(url); } catch { return false; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.toLowerCase();
  const matched = THIRD_PARTY_HOSTS.filter((entry) => {
    const slash = entry.indexOf('/');
    return slash === -1 ? matchesHost(host, entry) : matchesHost(host, entry.slice(0, slash)) && pathname.startsWith(entry.slice(slash));
  });
  if (matched.length === 0) return false;
  const targetHost = extractTargetHost(opts);
  return !(targetHost && isFirstPartyForTarget(host, targetHost, matched));
}

function isNonRetryableError(err) {
  const msg = err && err.message ? String(err.message) : String(err || '');
  return NON_RETRYABLE_NAVIGATION_RE.test(msg);
}

// ---------------------------------------------------------------------------
// stableGoto — 3-strike with exponential backoff
// ---------------------------------------------------------------------------

/**
 * page.goto with a 3-strike retry. Returns the response on success.
 * HTTP 4xx/5xx responses resolve normally and are returned immediately without
 * retrying. Deterministic permanent failures (DNS NXDOMAIN, SSRF abort, invalid
 * URL, TLS cert errors) fail closed without wasting retry backoff.
 *
 * @param {object} page                Playwright Page
 * @param {string} url
 * @param {object} [opts]
 * @param {number} [opts.retries=3]
 * @param {number} [opts.timeout=15000]
 * @param {number} [opts.budgetMs]     Optional total wall-clock budget across attempts
 * @param {number} [opts.backoffMs=500]
 * @param {string} [opts.waitUntil='networkidle']
 * @param {Function} [opts.onRetry]    Optional hook invoked before each retry attempt
 * @returns {Promise<object>}          Playwright Response
 */
async function stableGoto(page, url, opts = {}) {
  const retries = Number.isFinite(opts.retries) && opts.retries >= 1
    ? Math.floor(opts.retries)
    : DEFAULT_RETRIES;
  const timeout = Number.isFinite(opts.timeout) ? opts.timeout : DEFAULT_TIMEOUT_MS;
  const backoffMs = Number.isFinite(opts.backoffMs) ? opts.backoffMs : DEFAULT_BACKOFF_MS;
  const waitUntil = opts.waitUntil || 'networkidle';
  const deadline = Number.isFinite(opts.budgetMs) ? Date.now() + opts.budgetMs : null;

  let lastErr = null;
  let attemptsUsed = 0;
  for (let attempt = 1; attempt <= retries; attempt++) {
    const attemptTimeout = deadline === null
      ? timeout
      : Math.min(timeout, Math.max(1, deadline - Date.now()));
    attemptsUsed = attempt;
    try {
      const response = await page.goto(url, { timeout: attemptTimeout, waitUntil });
      return response;
    } catch (err) {
      lastErr = err;
      if (isNonRetryableError(err)) break;
      if (attempt < retries) {
        const wait = backoffMs * Math.pow(2, attempt - 1);
        if (deadline !== null && Date.now() + wait >= deadline) break;
        await sleep(wait);
        if (typeof opts.onRetry === 'function') opts.onRetry(attempt, err);
      }
    }
  }
  const summary = attemptsUsed === retries
    ? `all ${retries} attempts failed`
    : `failed after ${attemptsUsed} of ${retries} attempts`;
  const wrapped = new Error(`stableGoto: ${summary} for ${url}: ${lastErr && lastErr.message}`);
  if (lastErr && lastErr.name === 'TimeoutError') wrapped.name = 'TimeoutError';
  if (lastErr) wrapped.cause = lastErr;
  throw wrapped;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// withPageTimeout — canonical bounded deadline wrapper for untrusted page calls
// ---------------------------------------------------------------------------

/**
 * Bound an untrusted browser page operation (Promise or zero-arg thunk) with a
 * hard wall-clock deadline. Fails closed on non-positive or non-finite
 * timeoutMs so callers can never silently disable the timeout. Always clears
 * the timer in finally and suppresses late rejections after timeout.
 *
 * @template T
 * @param {Promise<T>|(() => Promise<T>|T)} promiseOrFn
 * @param {number} [timeoutMs=DEFAULT_PAGE_CALL_TIMEOUT_MS]
 * @param {string} [label='page call']
 * @returns {Promise<T>}
 */
function withPageTimeout(promiseOrFn, timeoutMs = DEFAULT_PAGE_CALL_TIMEOUT_MS, label = 'page call') {
  const effectiveLabel = typeof label === 'string' && label.trim() ? label.trim() : 'page call';
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    if (promiseOrFn && typeof promiseOrFn.then === 'function') {
      Promise.resolve(promiseOrFn).catch(() => { /* error-ok — suppress unhandled rejection on invalid timeout */ });
    }
    return Promise.reject(new RangeError(`withPageTimeout(${effectiveLabel}): timeoutMs must be a positive finite number, got ${String(timeoutMs)}`));
  }
  const ms = Math.min(timeoutMs, MAX_PAGE_CALL_TIMEOUT_MS);
  let taskPromise;
  if (typeof promiseOrFn === 'function') {
    taskPromise = Promise.resolve().then(() => promiseOrFn());
  } else if (promiseOrFn && typeof promiseOrFn.then === 'function') {
    taskPromise = Promise.resolve(promiseOrFn);
  } else {
    return Promise.reject(new TypeError(`withPageTimeout(${effectiveLabel}): expected a Promise or function`));
  }

  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      taskPromise.catch(() => { /* error-ok — suppress late rejection after deadline expires */ });
      const err = new Error(`Page call timed out after ${ms}ms (${effectiveLabel})`);
      err.code = 'PAGE_CALL_TIMEOUT';
      err.timeoutMs = ms;
      err.label = effectiveLabel;
      reject(err);
    }, ms);
  });

  return Promise.race([taskPromise, timeoutPromise]).finally(() => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  });
}

// ---------------------------------------------------------------------------
// installThirdPartyStubs — page.route to abort/stub tracking requests
// ---------------------------------------------------------------------------

/**
 * Install route handlers on a Playwright page that abort or stub
 * requests to known third-party tracking / analytics / ad domains.
 *
 * Best-effort: if page.route is not a function, returns silently.
 *
 * @param {object} page
 * @param {object} [opts]
 * @param {string} [opts.targetUrl]    Target URL whose host/subdomains stay first-party
 * @returns {Promise<{ stubbed: number }>}
 */
async function installThirdPartyStubs(page, opts = {}) {
  if (!page || typeof page.route !== 'function') {
    return { stubbed: 0 };
  }
  const targetHost = extractTargetHost(opts);
  const targetOpts = targetHost ? { targetHost } : undefined;
  let stubbed = 0;
  try {
    await page.route('**', async (route, request) => {
      // Use route.fallback() in Playwright so non-third-party requests chain into
      // earlier page.route handlers and context.route handlers (such as SSRF guard
      // and same-origin auth headers). Fall back to route.continue() for minimal mocks.
      const passThrough = () => (typeof route.fallback === 'function' ? route.fallback() : route.continue());
      try {
        const req = request || (typeof route.request === 'function' ? route.request() : null);
        if (isMainFrameNavigation(req)) {
          await passThrough();
          return;
        }
        const url = req && typeof req.url === 'function' ? req.url() : '';
        if (isThirdPartyUrl(url, targetOpts)) {
          stubbed += 1;
          const type = req && typeof req.resourceType === 'function' ? req.resourceType() : '';
          await route.fulfill({ ...(STUB_BY_TYPE.get(type) || STUB_FALLBACK) });
          return;
        }
        await passThrough();
      } catch {
        try { await passThrough(); } catch { /* error-ok — the route is already handled or the page is gone; nothing to continue */ }
      }
    });
  } catch {
    return { stubbed: 0 };
  }
  // The stubbed counter is a closure — caller can read it via the
  // returned object, but Playwright dispatches handlers async so the
  // count is only accurate after the page has navigated. The returned
  // object holds a snapshot of `stubbed` at any later moment via a
  // getter.
  return {
    get stubbed() { return stubbed; },
  };
}

// ---------------------------------------------------------------------------
// stabilisedContext — convenience: create a context with stubs ready
// ---------------------------------------------------------------------------

/**
 * Create a new browser context, then a new page, install third-party
 * stubs, and return { context, page, counters }.
 *
 * Caller is responsible for cleanup (context.close()).
 *
 * @param {object} browser   Playwright Browser
 * @param {object} [opts]
 * @returns {Promise<{ context: object, page: object, counters: object }>}
 */
async function stabilisedContext(browser, opts = {}) {
  if (!browser || typeof browser.newContext !== 'function') {
    throw new Error('stabilisedContext: invalid browser');
  }
  const context = await guardBrowser(browser, opts.hosted !== false).newContext(opts.contextOpts || {});
  const page = await context.newPage();
  const counters = await installThirdPartyStubs(page, opts);
  return { context, page, counters };
}

// ---------------------------------------------------------------------------

module.exports = {
  stableGoto,
  withPageTimeout,
  DEFAULT_PAGE_CALL_TIMEOUT_MS,
  installThirdPartyStubs,
  stabilisedContext,
  isThirdPartyUrl,
  THIRD_PARTY_HOSTS,
};
