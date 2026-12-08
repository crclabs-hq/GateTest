'use strict';

/**
 * Worker-only headless Playwright renderer adapter for url-render-worker (GT-F.140).
 * Pre-launch SSRF/DNS check, hop-by-hop 3xx redirect guard with strict cross-origin
 * allowlist + cookieless APIRequestContext, WebSocket SSRF guard, WebRTC/Worker/popup
 * hardening, hard timeout, HTML byte cap, fail-closed `not_checked`.
 */

const net = require('net');
const path = require('path');
const { resolveAndValidateUrl, isPrivateOrReservedIp, isMetadataHost, literalHostBlockReason, guardBrowser } = require('./ssrf-guard');
const { launchBrowser } = require('./browser-launcher');
const { stableGoto, installThirdPartyStubs, withPageTimeout } = require('./playwright-stability');

const DEFAULT_TIMEOUT_MS = 15_000, DEFAULT_MAX_BYTES = 2 * 1024 * 1024, MAX_REDIRECT_HOPS = 5;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']), NON_NETWORK_PROTOCOLS = new Set(['data:', 'blob:', 'about:']);
const CROSS_ORIGIN_SAFE_HEADERS = new Set(['accept', 'accept-language', 'user-agent']);
const WEBRTC_STRIP_SCRIPT = '(() => { for (const k of ["RTCPeerConnection","webkitRTCPeerConnection","mozRTCPeerConnection","RTCDataChannel","Worker","SharedWorker"]) { try { Object.defineProperty(globalThis, k, { value: undefined, configurable: false, writable: false }); } catch { globalThis[k] = undefined; } } try { Object.defineProperty(globalThis, "open", { value: () => null, configurable: false, writable: false }); } catch { globalThis.open = () => null; } })();';
const WS_REFUSAL_SCRIPT = "window.WebSocket = function WebSocket() { throw new DOMException('WebSocket refused by render egress guard', 'SecurityError'); };";

const isLoopbackHost = (h) => LOOPBACK_HOSTS.has(h) || /^127\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/.test(h);
const isAllowedLoopbackOrigin = (origin, opts) => !opts.targetOrigin || origin === opts.targetOrigin
  || (Array.isArray(opts._extraLoopbackOriginsForTest) && opts._extraLoopbackOriginsForTest.includes(origin));
const shortError = (err) => String(err && err.message ? err.message : err || 'unknown error').replace(/\s+/g, ' ').slice(0, 160);
const isTimeoutError = (err) => Boolean(err && (err.code === 'PAGE_CALL_TIMEOUT' || err.name === 'TimeoutError' || /timeout|timed out/i.test(String(err.message || ''))));
const failClosed = (reason, refused = false, extra = {}) => ({ status: 'not_checked', refused, reason, ...extra });

function filterHopHeaders(rawHeaders, { crossedOrigin, downgradedToGet }) {
  const out = {};
  for (const [k, v] of Object.entries(rawHeaders || {})) {
    const lk = k.toLowerCase();
    if (crossedOrigin) {
      if (CROSS_ORIGIN_SAFE_HEADERS.has(lk)) out[lk] = v;
    } else if (!downgradedToGet || (lk !== 'content-length' && lk !== 'content-type')) out[k] = v;
  }
  return out;
}

function resolvePlaywright() {
  try { return require('playwright'); } catch {
    for (const d of [path.join(__dirname, '..', '..', 'website'), path.join(process.cwd(), 'website')]) {
      try { return require(require.resolve('playwright', { paths: [d] })); } catch { /* error-ok — optional dir */ }
    }
  }
  return null;
}

async function validatePlaywrightTargetUrl(rawUrl, opts = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return { ok: false, reason: 'invalid_url' };
  let parsed;
  try { parsed = new URL(rawUrl.trim()); } catch { return { ok: false, reason: 'invalid_url' }; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, reason: 'unsupported_url_scheme' };
  if (parsed.username || parsed.password) return { ok: false, reason: 'url_credentials_forbidden' };
  const host = parsed.hostname.toLowerCase(), bareHost = host.replace(/^\[|\]$/g, '');
  if (!bareHost) return { ok: false, reason: 'invalid_url' };
  if (isMetadataHost(bareHost)) return { ok: false, reason: 'unsafe_metadata_host' };
  if (opts.allowLoopbackForTest === true && isLoopbackHost(bareHost)) return isAllowedLoopbackOrigin(parsed.origin, opts) ? { ok: true, url: parsed } : { ok: false, reason: 'unsafe_private_host' };
  if (literalHostBlockReason(host) || (net.isIP(bareHost) && isPrivateOrReservedIp(bareHost))) return { ok: false, reason: 'unsafe_private_host' };
  const dnsCheck = await resolveAndValidateUrl(parsed.href, opts._dnsAdapter ? { _dnsAdapter: opts._dnsAdapter } : {});
  return dnsCheck.ok ? { ok: true, url: parsed } : { ok: false, reason: dnsCheck.reason || 'unsafe_private_host' };
}

function isMainFrameNav(req) {
  if (!req) return false;
  let frame = null;
  if (typeof req.frame === 'function') { try { frame = req.frame(); } catch { frame = null; } }
  if (frame && typeof frame.parentFrame === 'function' && frame.parentFrame()) return false;
  return (typeof req.isNavigationRequest === 'function' && req.isNavigationRequest())
    || (typeof req.resourceType === 'function' && req.resourceType() === 'document');
}

async function installRenderWebSocketGuard(context, targetOrigin, opts = {}) {
  const blockedRequests = opts.blockedRequests || [];
  if (typeof context.routeWebSocket === 'function') {
    await context.routeWebSocket(/.*/, async (ws) => {
      const href = typeof ws.url === 'function' ? ws.url() : '';
      const refuse = (reason) => {
        blockedRequests.push({ url: href, reason });
        return Promise.resolve(ws.close({ code: 1008, reason: 'blocked by egress guard' })).catch(() => { /* error-ok — closed */ });
      };
      let parsed;
      try { parsed = new URL(href); } catch { return refuse('invalid_url'); }
      if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return refuse('unsupported_url_scheme');
      if (parsed.username || parsed.password) return refuse('url_credentials_forbidden');
      const httpUrl = new URL(parsed.href);
      httpUrl.protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:';
      const allowLoopback = opts.allowLoopbackForTest === true && httpUrl.origin === targetOrigin;
      const verdict = await validatePlaywrightTargetUrl(httpUrl.href, { allowLoopbackForTest: allowLoopback, targetOrigin, _dnsAdapter: opts._dnsAdapter }).catch(() => ({ ok: false, reason: 'validation_failed' }));
      return verdict && verdict.ok === true ? ws.connectToServer() : refuse((verdict && verdict.reason) || 'blocked');
    });
    return { ok: true };
  }
  if (typeof context.addInitScript === 'function') { await context.addInitScript(WS_REFUSAL_SCRIPT); return { ok: true }; }
  return { ok: false, reason: 'websocket_guard_unavailable' };
}

async function installRenderRouteGuard(context, targetOrigin, opts = {}) {
  const blockedRequests = opts.blockedRequests || [], verdicts = new Map();
  blockedRequests.blockedRedirectReason = null; blockedRequests.mainFrameTimedOut = false;
  const deadline = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? Date.now() + opts.timeoutMs : null;
  const remainingTimeout = () => (deadline === null ? undefined : Math.max(1, deadline - Date.now()));
  const abort = (route, href, reason, mainFrame, isRedirect = false) => {
    blockedRequests.push({ url: href, reason });
    if (mainFrame && !blockedRequests.blockedRedirectReason && (isRedirect || reason === 'cross_origin_redirect')) blockedRequests.blockedRedirectReason = reason;
    return route.abort('blockedbyclient');
  };
  const checkNetworkUrl = async (parsed, mainFrame, isRedirect) => {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, reason: isRedirect ? 'ssrf_redirect_blocked' : 'unsupported_url_scheme' };
    if (parsed.username || parsed.password) return { ok: false, reason: 'url_credentials_forbidden' };
    if (mainFrame && parsed.origin !== targetOrigin) return { ok: false, reason: 'cross_origin_redirect' };
    const allowLoopback = opts.allowLoopbackForTest === true && isAllowedLoopbackOrigin(parsed.origin, { targetOrigin, _extraLoopbackOriginsForTest: opts._extraLoopbackOriginsForTest });
    const key = `${parsed.origin}|${allowLoopback ? '1' : '0'}`;
    if (!verdicts.has(key)) verdicts.set(key, validatePlaywrightTargetUrl(parsed.href, { allowLoopbackForTest: allowLoopback, targetOrigin, _extraLoopbackOriginsForTest: opts._extraLoopbackOriginsForTest, _dnsAdapter: opts._dnsAdapter }).catch(() => ({ ok: false, reason: 'validation_failed' })));
    const verdict = await verdicts.get(key);
    return verdict && verdict.ok ? { ok: true } : { ok: false, reason: isRedirect && mainFrame ? 'ssrf_redirect_blocked' : ((verdict && verdict.reason) || 'blocked') };
  };
  await context.route('**/*', async (route, request) => {
    const pass = () => (typeof route.fallback === 'function' ? route.fallback() : route.continue());
    const req = request || (typeof route.request === 'function' ? route.request() : null);
    const href = req && typeof req.url === 'function' ? req.url() : '', mainFrame = isMainFrameNav(req);
    let parsed;
    try { parsed = new URL(href); } catch { return abort(route, href, 'invalid_url', mainFrame); }
    if (NON_NETWORK_PROTOCOLS.has(parsed.protocol)) return mainFrame && href !== 'about:blank' ? abort(route, href, 'unsupported_url_scheme', true) : pass();
    const initialVerdict = await checkNetworkUrl(parsed, mainFrame, false);
    if (!initialVerdict.ok) return abort(route, href, initialVerdict.reason, mainFrame);
    if (typeof route.fetch !== 'function' || typeof route.fulfill !== 'function') return abort(route, href, 'route_fetch_unavailable', mainFrame);
    let currentUrl = parsed, hopMethod = String(req && typeof req.method === 'function' ? req.method() : 'GET').toUpperCase(), downgradedToGet = false, crossedOrigin = parsed.origin !== targetOrigin, response;
    const hopReqCtxs = [];
    try {
      for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
        if (deadline !== null && Date.now() >= deadline) { if (mainFrame) blockedRequests.mainFrameTimedOut = true; return abort(route, currentUrl.href, 'render_timeout', mainFrame); }
        const t = remainingTimeout(), timeoutOpt = t !== undefined ? { timeout: t } : {};
        const reqHeaders = req && typeof req.headers === 'function' ? req.headers() : {};
        if (crossedOrigin) {
          if (hopMethod !== 'GET' && hopMethod !== 'HEAD') return abort(route, currentUrl.href, 'cross_origin_unsafe_method', mainFrame, true);
          if (typeof opts.createCookielessRequest !== 'function') return abort(route, currentUrl.href, 'cookieless_fetch_unavailable', mainFrame, true);
          const reqCtx = await opts.createCookielessRequest();
          hopReqCtxs.push(reqCtx);
          response = await reqCtx.fetch(currentUrl.href, { method: hopMethod, headers: filterHopHeaders(reqHeaders, { crossedOrigin: true, downgradedToGet }), maxRedirects: 0, ...timeoutOpt });
        } else if (hop === 0) {
          response = await route.fetch({ maxRedirects: 0, ...timeoutOpt });
        } else if (downgradedToGet && context && context.request && typeof context.request.fetch === 'function') {
          response = await context.request.fetch(currentUrl.href, { method: hopMethod, headers: filterHopHeaders(reqHeaders, { crossedOrigin: false, downgradedToGet: true }), maxRedirects: 0, ...timeoutOpt });
        } else {
          const fetchOpts = { url: currentUrl.href, method: hopMethod, maxRedirects: 0, ...timeoutOpt };
          if (downgradedToGet) { fetchOpts.postData = ''; fetchOpts.headers = filterHopHeaders(reqHeaders, { crossedOrigin: false, downgradedToGet: true }); }
          response = await route.fetch(fetchOpts);
        }
        const status = typeof response.status === 'function' ? response.status() : 200;
        const headers = typeof response.headers === 'function' ? response.headers() : {};
        const location = headers && (headers.location || headers.Location);
        if (status < 300 || status >= 400 || status === 304 || !location) break;
        if (typeof response.dispose === 'function') await response.dispose().catch(() => { /* error-ok — dispose */ });
        if (hop >= MAX_REDIRECT_HOPS) return abort(route, currentUrl.href, 'too_many_redirects', mainFrame, true);
        let nextUrl;
        try { nextUrl = new URL(location, currentUrl.href); } catch { return abort(route, String(location), 'ssrf_redirect_blocked', mainFrame, true); }
        const hopVerdict = await checkNetworkUrl(nextUrl, mainFrame, true);
        if (!hopVerdict.ok) return abort(route, nextUrl.href, hopVerdict.reason, mainFrame, true);
        if (nextUrl.origin !== currentUrl.origin) crossedOrigin = true;
        if (status === 303 || ((status === 301 || status === 302) && hopMethod === 'POST')) { hopMethod = 'GET'; downgradedToGet = true; }
        currentUrl = nextUrl;
      }
      const rawHeaders = typeof response.headers === 'function' ? response.headers() : null;
      const mustStrip = (k) => { const lk = k.toLowerCase(); return lk === 'location' || (crossedOrigin && lk === 'set-cookie'); };
      if (rawHeaders && Object.keys(rawHeaders).some(mustStrip)) {
        return await route.fulfill({ response, headers: Object.fromEntries(Object.entries(rawHeaders).filter(([k]) => !mustStrip(k))) });
      }
      return await route.fulfill({ response });
    } catch (err) {
      if (mainFrame && (isTimeoutError(err) || (deadline !== null && Date.now() >= deadline))) blockedRequests.mainFrameTimedOut = true;
      try { await route.abort('failed'); } catch { /* error-ok — route or page closed */ }
      return undefined;
    } finally {
      for (const rc of hopReqCtxs) {
        if (rc && typeof rc.dispose === 'function') { try { await rc.dispose(); } catch { /* error-ok — dispose */ } }
      }
    }
  });
  return blockedRequests;
}

function createPlaywrightUrlRenderer(config = {}) {
  const defaultMaxBytes = Number.isInteger(config.maxBytes) && config.maxBytes > 0 ? config.maxBytes : DEFAULT_MAX_BYTES;
  const allowLoopbackForTest = config.allowLoopbackForTest === true, hasInjected = Object.prototype.hasOwnProperty.call(config, 'playwright');
  return async function renderWithPlaywright({ url, timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = defaultMaxBytes, signal } = {}) {
    const preCheck = await validatePlaywrightTargetUrl(url, { allowLoopbackForTest, _dnsAdapter: config._dnsAdapter });
    if (!preCheck.ok) return failClosed(preCheck.reason, true);
    const pw = hasInjected ? config.playwright : resolvePlaywright();
    if (!pw || !pw.chromium || typeof pw.chromium.launch !== 'function') return failClosed('playwright_unavailable: package not installed');
    if (signal && signal.aborted) return failClosed('render_aborted');
    const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
    const deadlineMs = Date.now() + effectiveTimeout;
    const effectiveMaxBytes = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : defaultMaxBytes;
    const targetOrigin = preCheck.url.origin;
    let browser = null, context = null;
    const onAbort = () => {
      if (context && typeof context.close === 'function') context.close().catch(() => { /* error-ok — abort teardown */ });
      if (browser && typeof browser.close === 'function') browser.close().catch(() => { /* error-ok — abort teardown */ });
    };
    if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });
    try {
      let launched;
      try { launched = await launchBrowser(pw.chromium, { headless: true, timeout: effectiveTimeout }); } catch (launchErr) {
        return failClosed(signal && signal.aborted ? 'render_aborted' : `playwright_unavailable: ${shortError(launchErr)}`);
      }
      browser = guardBrowser(launched, !allowLoopbackForTest);
      if (signal && signal.aborted) return failClosed('render_aborted');
      context = await browser.newContext({ serviceWorkers: 'block', javaScriptEnabled: true });
      if (typeof context.addInitScript === 'function') await context.addInitScript(WEBRTC_STRIP_SCRIPT);
      const blockedRequests = [];
      const createCookielessRequest = pw.request && typeof pw.request.newContext === 'function'
        ? () => pw.request.newContext({ storageState: { cookies: [], origins: [] }, ignoreHTTPSErrors: false }) : null;
      const guardOpts = { allowLoopbackForTest, _extraLoopbackOriginsForTest: config._extraLoopbackOriginsForTest, _dnsAdapter: config._dnsAdapter, blockedRequests, createCookielessRequest, timeoutMs: effectiveTimeout };
      const wsGuard = await installRenderWebSocketGuard(context, targetOrigin, guardOpts);
      if (!wsGuard.ok) return failClosed(wsGuard.reason, true, { blockedRequests });
      await installRenderRouteGuard(context, targetOrigin, guardOpts);
      const page = await context.newPage();
      if (typeof context.on === 'function') context.on('page', (p) => { if (p !== page) p.close().catch(() => { /* error-ok — popup close */ }); });
      await installThirdPartyStubs(page, { targetUrl: preCheck.url.href });
      try {
        await stableGoto(page, preCheck.url.href, { retries: 1, timeout: effectiveTimeout, budgetMs: effectiveTimeout, waitUntil: config.waitUntil || 'networkidle' });
      } catch (navErr) {
        if (blockedRequests.blockedRedirectReason) return failClosed(blockedRequests.blockedRedirectReason, true, { blockedRequests });
        if (blockedRequests.mainFrameTimedOut) return failClosed('render_timeout');
        if (blockedRequests.length > 0 && /ERR_BLOCKED_BY_CLIENT|ERR_ABORTED/i.test(String((navErr && navErr.message) || navErr))) return failClosed(blockedRequests[0].reason, true, { blockedRequests });
        if (signal && signal.aborted) return failClosed('render_aborted');
        return failClosed(isTimeoutError(navErr) ? 'render_timeout' : `render_error: ${shortError(navErr)}`);
      }
      if (blockedRequests.blockedRedirectReason) return failClosed(blockedRequests.blockedRedirectReason, true, { blockedRequests });
      const finalUrl = typeof page.url === 'function' ? page.url() : preCheck.url.href;
      try { if (new URL(finalUrl).origin !== targetOrigin) return failClosed('cross_origin_redirect', true, { blockedRequests }); } catch { return failClosed('cross_origin_redirect', true, { blockedRequests }); }
      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 0) return failClosed('render_timeout');
      const html = await withPageTimeout(() => page.content(), remainingMs, 'url-render-playwright:page.content');
      const byteLength = Buffer.byteLength(String(html || ''), 'utf8');
      return byteLength > effectiveMaxBytes ? failClosed('rendered_html_too_large', false, { byteLength, maxBytes: effectiveMaxBytes }) : { html, finalUrl, blockedRequests };
    } catch (err) { return failClosed(signal && signal.aborted ? 'render_aborted' : (isTimeoutError(err) ? 'render_timeout' : `render_error: ${shortError(err)}`)); } finally {
      if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
      if (context && typeof context.close === 'function') { try { await context.close(); } catch { /* error-ok — closed */ } }
      if (browser && typeof browser.close === 'function') { try { await browser.close(); } catch { /* error-ok — closed */ } }
    }
  };
}

module.exports = { DEFAULT_TIMEOUT_MS, DEFAULT_MAX_BYTES, MAX_REDIRECT_HOPS, WEBRTC_STRIP_SCRIPT, resolvePlaywright, validatePlaywrightTargetUrl, installRenderWebSocketGuard, installRenderRouteGuard, createPlaywrightUrlRenderer };
