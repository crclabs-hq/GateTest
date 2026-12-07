'use strict';

/**
 * Worker-side URL scan entry (GT-F.140): calls `renderUrlInWorker` in
 * `WORKER_CONTEXT` with `createPlaywrightUrlRenderer`.
 * STRICT BOUNDARY: isolated scan workers ONLY — never imported by Next.js API routes.
 */

const { renderUrlInWorker, WORKER_CONTEXT, DEFAULT_TIMEOUT_MS, DEFAULT_MAX_BYTES } = require('../../../src/core/url-render-worker');
const { createPlaywrightUrlRenderer } = require('../../../src/core/url-render-playwright');

function buildPlaywrightConfig(opts = {}) {
  const cfg = { maxBytes: opts.maxBytes || DEFAULT_MAX_BYTES, allowLoopbackForTest: opts.allowLoopbackForTest === true };
  if (Object.prototype.hasOwnProperty.call(opts, 'playwright')) cfg.playwright = opts.playwright;
  if (opts._dnsAdapter) cfg._dnsAdapter = opts._dnsAdapter;
  if (opts.waitUntil) cfg.waitUntil = opts.waitUntil;
  return cfg;
}

function renderUrlForWorkerScan(opts = {}) {
  const {
    url, staticHtml = '', executionContext = WORKER_CONTEXT,
    timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = DEFAULT_MAX_BYTES, renderFn, allowLoopbackForTest = false,
  } = opts;
  const renderer = typeof renderFn === 'function'
    ? renderFn
    : createPlaywrightUrlRenderer(buildPlaywrightConfig({ ...opts, maxBytes, allowLoopbackForTest }));
  return renderUrlInWorker({ url, staticHtml, executionContext, renderFn: renderer, allowLoopbackForTest, timeoutMs, maxBytes });
}

function createWorkerUrlRenderShell(opts = {}) {
  return (targetUrl, staticHtml) => renderUrlForWorkerScan({ ...opts, url: targetUrl, staticHtml });
}

async function scanUrlInWorker(opts = {}) {
  if (typeof opts.scanWebsite === 'function') {
    return opts.scanWebsite(opts.url, { renderShell: createWorkerUrlRenderShell(opts) });
  }
  return renderUrlForWorkerScan(opts);
}

module.exports = { WORKER_CONTEXT, renderUrlForWorkerScan, createWorkerUrlRenderShell, scanUrlInWorker };
