'use strict';

/**
 * Worker-only headless Playwright renderer adapter for url-render-worker (GT-F.140).
 * Pre-launch SSRF + DNS/IP check, page.route origin/SSRF interception, WebRTC stripping,
 * hard timeout, HTML byte cap, guaranteed cleanup, fail-closed `not_checked` verdicts.
 */

const net = require('node:net');
const path = require('node:path');
const {
  resolveAndValidateUrl, isPrivateOrReservedIp, isMetadataHost, literalHostBlockReason, guardBrowser,
} = require('./ssrf-guard');
const { launchBrowser } = require('./browser-launcher');
const { stableGoto, installThirdPartyStubs } = require('./playwright-stability');

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const NON_NETWORK_PROTOCOLS = new Set(['data:', 'blob:', 'about:']);
const WEBRTC_STRIP_SCRIPT = '(() => { for (const k of ["RTCPeerConnection","webkitRTCPeerConnection","mozRTCPeerConnection","RTCDataChannel"]) { try { Object.defineProperty(globalThis, k, { value: undefined, configurable: false, writable: false }); } catch { globalThis[k] = undefined; } } })();';

function isLoopbackHost(bareHost) {
  return LOOPBACK_HOSTS.has(bareHost) || /^127\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/.test(bareHost);
}

function resolvePlaywright() {
  try { return require('playwright'); } catch {
    for (const fromDir of [path.join(__dirname, '..', '..', 'website'), path.join(process.cwd(), 'website')]) {
      try {
        const resolved = require.resolve('playwright', { paths: [fromDir] });
        return require(resolved);
      } catch { /* error-ok — playwright not resolvable from this candidate dir */ }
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
  const host = parsed.hostname.toLowerCase();
  const bareHost = host.replace(/^\[|\]$/g, '');
  if (!bareHost) return { ok: false, reason: 'invalid_url' };
  if (isMetadataHost(bareHost)) return { ok: false, reason: 'unsafe_metadata_host' };
  if (opts.allowLoopbackForTest === true && isLoopbackHost(bareHost)) return { ok: true, url: parsed };
  if (literalHostBlockReason(host) || (net.isIP(bareHost) && isPrivateOrReservedIp(bareHost))) {
    return { ok: false, reason: 'unsafe_private_host' };
  }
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

async function installRenderRouteGuard(page, targetOrigin, opts = {}) {
  const blockedRequests = [];
  const verdicts = new Map();
  const abort = (route, href, reason) => { blockedRequests.push({ url: href, reason }); return route.abort('blockedbyclient'); };
  await page.route('**/*', async (route, request) => {
    const pass = () => (typeof route.fallback === 'function' ? route.fallback() : route.continue());
    const req = request || (typeof route.request === 'function' ? route.request() : null);
    const href = req && typeof req.url === 'function' ? req.url() : '';
    let parsed;
    try { parsed = new URL(href); } catch { return abort(route, href, 'invalid_url'); }
    if (NON_NETWORK_PROTOCOLS.has(parsed.protocol)) return pass();
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return abort(route, href, 'unsupported_url_scheme');
    if (isMainFrameNav(req) && parsed.origin !== targetOrigin) return abort(route, href, 'cross_origin_redirect');
    const allowLoopback = opts.allowLoopbackForTest === true && parsed.origin === targetOrigin;
    const key = `${parsed.origin}|${allowLoopback ? '1' : '0'}`;
    if (!verdicts.has(key)) {
      verdicts.set(key, validatePlaywrightTargetUrl(href, { allowLoopbackForTest: allowLoopback, _dnsAdapter: opts._dnsAdapter }).catch(() => ({ ok: false, reason: 'validation_failed' })));
    }
    const verdict = await verdicts.get(key);
    return verdict && verdict.ok ? pass() : abort(route, href, (verdict && verdict.reason) || 'blocked');
  });
  return blockedRequests;
}

const shortError = (err) => String(err && err.message ? err.message : err || 'unknown error').replace(/\s+/g, ' ').slice(0, 160);

function createPlaywrightUrlRenderer(config = {}) {
  const defaultMaxBytes = Number.isInteger(config.maxBytes) && config.maxBytes > 0 ? config.maxBytes : DEFAULT_MAX_BYTES;
  const allowLoopbackForTest = config.allowLoopbackForTest === true;
  const hasInjected = Object.prototype.hasOwnProperty.call(config, 'playwright');

  return async function renderWithPlaywright({ url, timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = defaultMaxBytes, signal } = {}) {
    const preCheck = await validatePlaywrightTargetUrl(url, { allowLoopbackForTest, _dnsAdapter: config._dnsAdapter });
    if (!preCheck.ok) return { status: 'not_checked', refused: true, reason: preCheck.reason };
    const pw = hasInjected ? config.playwright : resolvePlaywright();
    if (!pw || !pw.chromium || typeof pw.chromium.launch !== 'function') {
      return { status: 'not_checked', refused: false, reason: 'playwright_unavailable: package not installed' };
    }
    const effectiveTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
    const effectiveMaxBytes = Number.isInteger(maxBytes) && maxBytes > 0 ? maxBytes : defaultMaxBytes;
    const targetOrigin = preCheck.url.origin;
    let browser = null;
    let context = null;
    const onAbort = () => {
      if (context && typeof context.close === 'function') context.close().catch(() => { /* error-ok — abort teardown */ });
      if (browser && typeof browser.close === 'function') browser.close().catch(() => { /* error-ok — abort teardown */ });
    };
    if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', onAbort, { once: true });

    try {
      let launched;
      try {
        launched = await launchBrowser(pw.chromium, { headless: true, timeout: effectiveTimeout });
      } catch (launchErr) {
        return { status: 'not_checked', refused: false, reason: `playwright_unavailable: ${shortError(launchErr)}` };
      }
      browser = guardBrowser(launched, !allowLoopbackForTest);
      context = await browser.newContext({ serviceWorkers: 'block', javaScriptEnabled: true });
      if (typeof context.addInitScript === 'function') await context.addInitScript(WEBRTC_STRIP_SCRIPT);
      const page = await context.newPage();
      await installThirdPartyStubs(page, { targetUrl: preCheck.url.href });
      const blockedRequests = await installRenderRouteGuard(page, targetOrigin, { allowLoopbackForTest, _dnsAdapter: config._dnsAdapter });
      try {
        await stableGoto(page, preCheck.url.href, { retries: 1, timeout: effectiveTimeout, budgetMs: effectiveTimeout, waitUntil: config.waitUntil || 'networkidle' });
      } catch (navErr) {
        if (blockedRequests.length > 0) return { status: 'not_checked', refused: true, reason: blockedRequests[0].reason, blockedRequests };
        if (navErr && navErr.name === 'TimeoutError') return { status: 'not_checked', refused: false, reason: 'render_timeout' };
        throw navErr;
      }
      const finalUrl = typeof page.url === 'function' ? page.url() : preCheck.url.href;
      try {
        if (new URL(finalUrl).origin !== targetOrigin) return { status: 'not_checked', refused: true, reason: 'cross_origin_redirect', blockedRequests };
      } catch { return { status: 'not_checked', refused: true, reason: 'cross_origin_redirect', blockedRequests }; }
      const html = await page.content();
      const byteLength = Buffer.byteLength(String(html || ''), 'utf8');
      if (byteLength > effectiveMaxBytes) return { status: 'not_checked', refused: false, reason: 'rendered_html_too_large', byteLength, maxBytes: effectiveMaxBytes };
      return { html, finalUrl, blockedRequests };
    } finally {
      if (signal && typeof signal.removeEventListener === 'function') signal.removeEventListener('abort', onAbort);
      if (context && typeof context.close === 'function') { try { await context.close(); } catch { /* error-ok — already closed */ } }
      if (browser && typeof browser.close === 'function') { try { await browser.close(); } catch { /* error-ok — already closed */ } }
    }
  };
}

module.exports = {
  DEFAULT_TIMEOUT_MS, DEFAULT_MAX_BYTES, WEBRTC_STRIP_SCRIPT,
  resolvePlaywright, validatePlaywrightTargetUrl, installRenderRouteGuard, createPlaywrightUrlRenderer,
};
