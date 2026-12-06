'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  assertWorkerExecutionContext,
  detectClientRenderedShell,
  renderUrlInWorker,
} = require('../src/core/url-render-worker');
const { assessPageContent } = require('../src/core/page-content-assess');

const TARGET_URL = 'https://app.example.com/share/demo';
const SPA_ROOT_SHELL = '<!doctype html><html><body><div id="root"></div><script src="/app.js"></script></body></html>';
const IFRAME_SHARE_SHELL = '<!doctype html><html><body><header>Shared Preview</header><iframe src="https://app.example.com/embed/42"></iframe></body></html>';
const RENDERED_DOM = '<!doctype html><html><body><main><h1>Product Overview</h1><p>This rendered application displays complete documentation, accessible landmarks, and interactive navigation details for inspection.</p></main></body></html>';
const SSR_PAGE = '<!doctype html><html><body><main><h1>Server Rendered Guide</h1><p>This document ships full article content directly from the origin server without needing client JavaScript execution to inspect its text.</p></main></body></html>';
const SSR_WITH_MINOR_IFRAME = '<!doctype html><html><body><main><h1>Editorial Post</h1><p>Server-rendered long-form journalism providing comprehensive context, technical analysis, benchmarks, and verifiable citations across multiple sentences so the embedded video player never dominates the page body.</p><iframe src="https://media.example.com/v/9"></iframe></main></body></html>';

describe('GT-F.140 url-render-worker — Control 1: SPA and iframe shells rendered in scan_worker', () => {
  it('detects SPA mount shells and iframe-dominated shells accurately', () => {
    assert.equal(detectClientRenderedShell('<div id="root"></div>').isShell, true);
    assert.equal(detectClientRenderedShell('<div id="app"></div>').shellKind, 'spa_shell');
    assert.equal(detectClientRenderedShell('<div id="__next">   </div>').shellKind, 'spa_shell');
    assert.equal(detectClientRenderedShell(IFRAME_SHARE_SHELL).shellKind, 'iframe_shell');
    assert.equal(detectClientRenderedShell(SSR_PAGE).isShell, false);
    assert.equal(detectClientRenderedShell(SSR_WITH_MINOR_IFRAME).isShell, false);
  });

  it('renders SPA root and iframe share shells inside scan_worker into inspectable DOM', async () => {
    const calls = [];
    const spaRes = await renderUrlInWorker({
      url: TARGET_URL,
      staticHtml: SPA_ROOT_SHELL,
      executionContext: 'scan_worker',
      timeoutMs: 2000,
      renderFn: async (args) => { calls.push(args); return { html: RENDERED_DOM }; },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, TARGET_URL);
    assert.equal(calls[0].timeoutMs, 2000);
    assert.equal(spaRes.status, 'rendered');
    assert.equal(spaRes.mode, 'headless_worker');
    assert.equal(spaRes.renderedInWorker, true);
    assert.equal(spaRes.html, RENDERED_DOM);
    assert.equal(spaRes.byteLength, Buffer.byteLength(RENDERED_DOM, 'utf8'));
    assert.ok(Number.isFinite(spaRes.durationMs) && spaRes.durationMs >= 0);
    assert.equal(assessPageContent(spaRes.html).inspected, true);

    const iframeRes = await renderUrlInWorker({
      url: TARGET_URL,
      staticHtml: IFRAME_SHARE_SHELL,
      executionContext: 'scan_worker',
      renderFn: async () => RENDERED_DOM,
    });
    assert.equal(iframeRes.status, 'rendered');
    assert.equal(iframeRes.mode, 'headless_worker');
    assert.equal(iframeRes.renderedInWorker, true);
    assert.equal(assessPageContent(iframeRes.html).inspected, true);
  });
});

describe('GT-F.140 url-render-worker — Control 2: web_request context refused fail-closed', () => {
  it('refuses headless render inside web_request with 0 renderFn calls', async () => {
    let calls = 0;
    const res = await renderUrlInWorker({
      url: TARGET_URL,
      staticHtml: SPA_ROOT_SHELL,
      executionContext: 'web_request',
      renderFn: async () => { calls += 1; return RENDERED_DOM; },
    });
    assert.equal(calls, 0);
    assert.equal(res.status, 'not_checked');
    assert.equal(res.refused, true);
    assert.equal(res.reason, 'headless_render_forbidden_in_web_request');
    assert.equal(res.renderedInWorker, false);
  });

  it('refuses missing or unknown execution contexts fail-closed', () => {
    const webVerdict = assertWorkerExecutionContext('web_request');
    assert.equal(webVerdict.allowed, false);
    assert.equal(webVerdict.status, 'not_checked');
    assert.equal(webVerdict.refused, true);
    assert.equal(webVerdict.reason, 'headless_render_forbidden_in_web_request');

    const unknownVerdict = assertWorkerExecutionContext('cron_unknown');
    assert.equal(unknownVerdict.allowed, false);
    assert.equal(unknownVerdict.status, 'not_checked');
    assert.equal(unknownVerdict.refused, true);
    assert.equal(unknownVerdict.reason, 'headless_render_requires_scan_worker');

    assert.equal(assertWorkerExecutionContext('scan_worker').allowed, true);
  });
});

describe('GT-F.140 url-render-worker — Control 3: SSR pages skip headless render', () => {
  it('returns static_sufficient without calling renderFn for SSR HTML and minor iframe', async () => {
    let calls = 0;
    const renderFn = async () => { calls += 1; return RENDERED_DOM; };

    const ssrRes = await renderUrlInWorker({ url: TARGET_URL, staticHtml: SSR_PAGE, executionContext: 'web_request', renderFn });
    assert.equal(ssrRes.status, 'rendered');
    assert.equal(ssrRes.mode, 'static_sufficient');
    assert.equal(ssrRes.renderedInWorker, false);
    assert.equal(ssrRes.html, SSR_PAGE);

    const iframeSsrRes = await renderUrlInWorker({ url: TARGET_URL, staticHtml: SSR_WITH_MINOR_IFRAME, executionContext: 'scan_worker', renderFn });
    assert.equal(iframeSsrRes.status, 'rendered');
    assert.equal(iframeSsrRes.mode, 'static_sufficient');
    assert.equal(iframeSsrRes.renderedInWorker, false);
    assert.equal(calls, 0);
  });
});

describe('GT-F.140 url-render-worker — Control 4: timeout, unsafe URLs, caps, and failures', () => {
  it('times out a hanging renderFn cleanly and aborts signal', async () => {
    let aborted = false;
    const res = await renderUrlInWorker({
      url: TARGET_URL,
      staticHtml: SPA_ROOT_SHELL,
      executionContext: 'scan_worker',
      timeoutMs: 30,
      renderFn: ({ signal }) => new Promise((resolve) => {
        signal.addEventListener('abort', () => { aborted = true; resolve(''); });
      }),
    });
    assert.equal(res.status, 'not_checked');
    assert.equal(res.reason, 'render_timeout');
    assert.equal(res.renderedInWorker, false);
    assert.equal(aborted, true);
  });

  it('refuses unsafe schemes, loopback, and cloud metadata URLs fail-closed', async () => {
    const blockedUrls = [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'http://169.254.169.254/latest/meta-data/',
      'http://127.0.0.1:8080/admin',
      'http://localhost:3000/',
      'http://[::1]/internal',
    ];
    let calls = 0;
    for (const badUrl of blockedUrls) {
      const res = await renderUrlInWorker({
        url: badUrl,
        staticHtml: SPA_ROOT_SHELL,
        executionContext: 'scan_worker',
        renderFn: async () => { calls += 1; return RENDERED_DOM; },
      });
      assert.equal(res.status, 'not_checked', `expected not_checked for ${badUrl}`);
      assert.equal(res.refused, true, `expected refused for ${badUrl}`);
      assert.equal(res.renderedInWorker, false);
    }
    assert.equal(calls, 0);
  });

  it('reports honest not_checked on missing renderer, error, empty shell, and byte cap', async () => {
    const base = { url: TARGET_URL, staticHtml: SPA_ROOT_SHELL, executionContext: 'scan_worker' };
    const missing = await renderUrlInWorker(base);
    assert.equal(missing.status, 'not_checked');
    assert.equal(missing.reason, 'renderer_unavailable');

    const errored = await renderUrlInWorker({ ...base, renderFn: async () => { throw new Error('chromium crashed'); } });
    assert.equal(errored.status, 'not_checked');
    assert.equal(errored.reason, 'render_error');

    const stillEmpty = await renderUrlInWorker({ ...base, renderFn: async () => SPA_ROOT_SHELL });
    assert.equal(stillEmpty.status, 'not_checked');
    assert.equal(stillEmpty.reason, 'rendered_empty_shell');

    const tooBig = await renderUrlInWorker({ ...base, maxBytes: 64, renderFn: async () => RENDERED_DOM });
    assert.equal(tooBig.status, 'not_checked');
    assert.equal(tooBig.reason, 'rendered_html_too_large');
  });
});
