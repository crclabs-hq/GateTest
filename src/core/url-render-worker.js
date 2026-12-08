'use strict';

/**
 * Worker-only headless JS render orchestrator for scan_url (GT-F.140).
 * Client-rendered SPA and iframe shells are rendered headless only inside the
 * scan worker (never inside a stateless web request); refusals and failures
 * always return an honest `not_checked` verdict.
 */

const net = require('net');
const { assessPageContent, bodyOf } = require('./page-content-assess');
const { replaceSpans, commentKind, tagKind, stripElementSpans } = require('./html-extract');
const { isPrivateOrReservedIp, isMetadataHost, literalHostBlockReason } = require('./ssrf-guard');
const { validateDomainForProbing } = require('./pentest/dns-verify');

const WORKER_CONTEXT = 'scan_worker';
const WEB_REQUEST_CONTEXT = 'web_request';
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const EMPTY_MOUNT_VISIBLE_MAX = 80;
const MOUNT_TAG_NAMES = new Set(['div', 'main', 'section']);
const SPA_MOUNT_ID_RE = /\bid\s*=\s*(?:"(?:root|app|__next|__nuxt|___gatsby|svelte|q-app)"|'(?:root|app|__next|__nuxt|___gatsby|svelte|q-app)')/i;

function assertWorkerExecutionContext(executionContext) {
  if (executionContext === WEB_REQUEST_CONTEXT) {
    return { allowed: false, status: 'not_checked', refused: true, reason: 'headless_render_forbidden_in_web_request' };
  }
  if (executionContext !== WORKER_CONTEXT) {
    return { allowed: false, status: 'not_checked', refused: true, reason: 'headless_render_requires_scan_worker' };
  }
  return { allowed: true, status: 'allowed', refused: false, executionContext: WORKER_CONTEXT };
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

function isLoopbackHost(bareHost) {
  return LOOPBACK_HOSTS.has(bareHost) || /^127\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})\.(?:0|[1-9]\d{0,2})$/.test(bareHost);
}

function validateRenderTargetUrl(rawUrl, opts = {}) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) return { ok: false, reason: 'invalid_url' };
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { ok: false, reason: 'invalid_url' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, reason: 'unsupported_url_scheme' };
  if (parsed.username || parsed.password) return { ok: false, reason: 'url_credentials_forbidden' };
  const host = parsed.hostname.toLowerCase();
  const bareHost = host.replace(/^\[|\]$/g, '');
  if (!bareHost) return { ok: false, reason: 'invalid_url' };
  if (isMetadataHost(bareHost)) return { ok: false, reason: 'unsafe_metadata_host' };
  if (opts.allowLoopbackForTest === true && isLoopbackHost(bareHost)) return { ok: true, url: parsed };
  if (literalHostBlockReason(host)) return { ok: false, reason: 'unsafe_private_host' };
  if (net.isIP(bareHost)) {
    return isPrivateOrReservedIp(bareHost) ? { ok: false, reason: 'unsafe_private_host' } : { ok: true, url: parsed };
  }
  const shape = validateDomainForProbing(bareHost);
  if (!shape.ok) {
    return { ok: false, reason: shape.reason === 'domain-metadata-endpoint' ? 'unsafe_metadata_host' : 'unsafe_private_host' };
  }
  return { ok: true, url: parsed };
}

function stripNonVisibleMarkup(html) {
  let out = replaceSpans(html, [commentKind], () => ' ');
  for (const tag of ['script', 'style', 'noscript', 'svg']) {
    out = stripElementSpans(out, [tag], { closer: 'plain', needsGt: false }, () => ' ');
  }
  return out;
}

function extractVisibleTextLength(inertHtml) {
  return replaceSpans(bodyOf(inertHtml), [tagKind(0)], () => ' ').replace(/\s+/g, ' ').trim().length;
}

function hasEmptySpaMount(inertHtml) {
  let pos = 0;
  while (pos < inertHtml.length) {
    const open = inertHtml.indexOf('<', pos);
    if (open === -1) return false;
    const close = inertHtml.indexOf('>', open + 1);
    if (close === -1) return false;
    pos = close + 1;
    const rawTag = inertHtml.slice(open + 1, close).trim();
    if (!rawTag || rawTag.startsWith('/') || rawTag.startsWith('!')) continue;
    const spaceIdx = rawTag.search(/\s/);
    if (spaceIdx === -1) continue;
    const tagName = rawTag.slice(0, spaceIdx).toLowerCase();
    if (!MOUNT_TAG_NAMES.has(tagName) || !SPA_MOUNT_ID_RE.test(rawTag.slice(spaceIdx))) continue;
    const tail = inertHtml.slice(close + 1).trimStart();
    if (tail.toLowerCase().startsWith(`</${tagName}`) && tail.slice(tagName.length + 2).trimStart().startsWith('>')) {
      return true;
    }
  }
  return false;
}

function detectClientRenderedShell(html) {
  if (typeof html !== 'string' || html.trim().length === 0) {
    return { isShell: true, shellKind: 'empty_document', reason: 'static_html_empty', visibleTextLength: 0, iframeCount: 0 };
  }
  const inert = stripNonVisibleMarkup(html);
  const visibleTextLength = extractVisibleTextLength(inert);
  const assessed = assessPageContent(html);
  const iframeCount = assessed.iframes.length;

  if (assessed.dominantIframe) {
    return { isShell: true, shellKind: 'iframe_shell', reason: 'dominant_iframe_shell', visibleTextLength, iframeCount };
  }
  if (!assessed.inspected) {
    return { isShell: true, shellKind: 'spa_shell', reason: assessed.reason || 'client_rendered_shell', visibleTextLength, iframeCount };
  }
  if (hasEmptySpaMount(inert) && visibleTextLength < EMPTY_MOUNT_VISIBLE_MAX) {
    return { isShell: true, shellKind: 'spa_shell', reason: 'empty_spa_mount_shell', visibleTextLength, iframeCount };
  }
  if (visibleTextLength === 0) {
    return { isShell: true, shellKind: 'empty_document', reason: 'empty_body_text', visibleTextLength, iframeCount };
  }
  return { isShell: false, shellKind: null, reason: null, visibleTextLength, iframeCount };
}

function invokeRenderWithTimeout(renderFn, url, timeoutMs) {
  const controller = new AbortController();
  let timer = null;
  let settled = false;
  return new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      controller.abort();
      const timeoutErr = new Error(`render timed out after ${timeoutMs}ms`);
      timeoutErr.code = 'RENDER_TIMEOUT';
      reject(timeoutErr);
    }, timeoutMs);

    Promise.resolve()
      .then(() => renderFn({ url, timeoutMs, signal: controller.signal }))
      .then((output) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(output);
      })
      .catch((err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
  });
}

function finalizeRenderedOutput(output, { maxBytes, durationMs, shell }) {
  if (output && typeof output === 'object' && output.status === 'not_checked') {
    return {
      status: 'not_checked',
      refused: Boolean(output.refused),
      reason: typeof output.reason === 'string' && output.reason ? output.reason : 'render_error',
      ...(output.byteLength !== undefined ? { byteLength: output.byteLength } : {}),
      ...(output.maxBytes !== undefined ? { maxBytes: output.maxBytes } : {}),
      renderedInWorker: false,
      durationMs,
      shellDetection: shell,
    };
  }
  const renderedHtml = typeof output === 'string'
    ? output
    : (output && typeof output === 'object' && typeof output.html === 'string' ? output.html : null);
  if (renderedHtml === null) {
    return { status: 'not_checked', refused: false, reason: 'render_error', renderedInWorker: false, durationMs, shellDetection: shell };
  }
  const byteLength = Buffer.byteLength(renderedHtml, 'utf8');
  if (byteLength > maxBytes) {
    return { status: 'not_checked', refused: false, reason: 'rendered_html_too_large', byteLength, maxBytes, renderedInWorker: false, durationMs, shellDetection: shell };
  }
  const postShell = detectClientRenderedShell(renderedHtml);
  if (postShell.isShell) {
    return { status: 'not_checked', refused: false, reason: 'rendered_empty_shell', renderedInWorker: true, byteLength, durationMs, shellDetection: postShell };
  }
  return { status: 'rendered', mode: 'headless_worker', html: renderedHtml, renderedInWorker: true, byteLength, durationMs, shellDetection: postShell };
}

async function renderUrlInWorker({
  url,
  staticHtml = '',
  executionContext,
  renderFn,
  useDefaultPlaywright = false,
  allowLoopbackForTest = false,
  playwrightOpts = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxBytes = DEFAULT_MAX_BYTES,
} = {}) {
  const urlCheck = validateRenderTargetUrl(url, { allowLoopbackForTest });
  if (!urlCheck.ok) return { status: 'not_checked', refused: true, reason: urlCheck.reason, renderedInWorker: false };
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return { status: 'not_checked', refused: true, reason: 'invalid_timeout', renderedInWorker: false };
  }
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    return { status: 'not_checked', refused: true, reason: 'invalid_max_bytes', renderedInWorker: false };
  }
  const shell = detectClientRenderedShell(staticHtml);
  if (!shell.isShell) {
    return {
      status: 'rendered',
      mode: 'static_sufficient',
      html: staticHtml,
      renderedInWorker: false,
      byteLength: Buffer.byteLength(staticHtml, 'utf8'),
      shellDetection: shell,
    };
  }
  const ctxCheck = assertWorkerExecutionContext(executionContext);
  if (!ctxCheck.allowed) {
    return { status: 'not_checked', refused: true, reason: ctxCheck.reason, renderedInWorker: false, shellDetection: shell };
  }
  let effectiveRenderFn = renderFn;
  if (typeof renderFn !== 'function') {
    if (useDefaultPlaywright === true) {
      const { createPlaywrightUrlRenderer } = require('./url-render-playwright');
      effectiveRenderFn = createPlaywrightUrlRenderer({ ...playwrightOpts, maxBytes, allowLoopbackForTest });
    } else {
      return { status: 'not_checked', refused: false, reason: 'renderer_unavailable', renderedInWorker: false, shellDetection: shell };
    }
  }
  const startedAt = Date.now();
  try {
    const output = await invokeRenderWithTimeout(effectiveRenderFn, urlCheck.url.href, timeoutMs);
    return finalizeRenderedOutput(output, { maxBytes, durationMs: Date.now() - startedAt, shell });
  } catch (err) {
    const durationMs = Date.now() - startedAt;
    if (err && err.code === 'RENDER_TIMEOUT') {
      return { status: 'not_checked', refused: false, reason: 'render_timeout', renderedInWorker: false, durationMs, shellDetection: shell };
    }
    return {
      status: 'not_checked',
      refused: false,
      reason: 'render_error',
      detail: err && err.message ? String(err.message).slice(0, 200) : 'render_failed',
      renderedInWorker: false,
      durationMs,
      shellDetection: shell,
    };
  }
}

module.exports = {
  WORKER_CONTEXT,
  WEB_REQUEST_CONTEXT,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_BYTES,
  assertWorkerExecutionContext,
  validateRenderTargetUrl,
  detectClientRenderedShell,
  renderUrlInWorker,
};
