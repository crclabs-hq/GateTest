'use strict';

/** Worker-side URL scan entry (GT-F.140): isolated scan workers ONLY — never imported by Next.js API routes. */

const { renderUrlInWorker, WORKER_CONTEXT, DEFAULT_TIMEOUT_MS, DEFAULT_MAX_BYTES } = require('../../../src/core/url-render-worker');
const { createPlaywrightUrlRenderer } = require('../../../src/core/url-render-playwright');

function buildPlaywrightConfig(opts = {}) {
  const cfg = { maxBytes: opts.maxBytes || DEFAULT_MAX_BYTES };
  if (Object.prototype.hasOwnProperty.call(opts, 'playwright')) cfg.playwright = opts.playwright;
  if (opts._dnsAdapter) cfg._dnsAdapter = opts._dnsAdapter;
  if (opts.waitUntil) cfg.waitUntil = opts.waitUntil;
  return cfg;
}

function renderUrlForWorkerScan(opts = {}) {
  const { url, staticHtml = '', executionContext = WORKER_CONTEXT, timeoutMs = DEFAULT_TIMEOUT_MS, maxBytes = DEFAULT_MAX_BYTES, renderFn } = opts;
  const renderer = typeof renderFn === 'function' ? renderFn : createPlaywrightUrlRenderer(buildPlaywrightConfig({ ...opts, maxBytes }));
  return renderUrlInWorker({ url, staticHtml, executionContext, renderFn: renderer, timeoutMs, maxBytes });
}

const createWorkerUrlRenderShell = (opts = {}) => (targetUrl, staticHtml) => renderUrlForWorkerScan({ ...opts, url: targetUrl, staticHtml });

function scanUrlInWorker(opts = {}) {
  return typeof opts.scanWebsite === 'function'
    ? opts.scanWebsite(opts.url, { renderShell: createWorkerUrlRenderShell(opts) })
    : renderUrlForWorkerScan(opts);
}

module.exports = { WORKER_CONTEXT, renderUrlForWorkerScan, createWorkerUrlRenderShell, scanUrlInWorker };
