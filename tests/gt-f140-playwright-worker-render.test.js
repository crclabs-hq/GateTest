'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { renderUrlInWorker, WORKER_CONTEXT, WEB_REQUEST_CONTEXT } = require('../src/core/url-render-worker');
const { WEBRTC_STRIP_SCRIPT, resolvePlaywright, installRenderRouteGuard, createPlaywrightUrlRenderer } = require('../src/core/url-render-playwright');
const { renderUrlForWorkerScan, scanUrlInWorker } = require('../website/app/lib/worker-url-scan');

const SSR_HTML = '<!doctype html><html><head><title>Static SSR Guide</title></head><body><main><h1>Static SSR Guide</h1><p>This server-rendered document ships complete visible documentation directly in HTML without requiring headless browser JavaScript execution.</p></main></body></html>';
const SPA_HTML = '<!doctype html><html><head><title>SPA Shell</title></head><body><div id="root"></div><script>document.getElementById("root").textContent="hydrated client application content rendered inside scan worker with WebRTC=" + typeof window.RTCPeerConnection;</script></body></html>';
const LARGE_HTML = `<!doctype html><html><body><main>${'x'.repeat(2048)}</main></body></html>`;
const PUBLIC_DNS = { lookup: async () => [{ address: '93.184.216.34', family: 4 }] };

function hasLocalChromium() {
  const pw = resolvePlaywright();
  if (!pw || !pw.chromium || typeof pw.chromium.executablePath !== 'function') return false;
  try { return fs.existsSync(pw.chromium.executablePath()); } catch { return false; }
}

function makeFakePlaywright({ content = SSR_HTML, gotoErr = null, finalUrl = 'https://app.example.com/spa' } = {}) {
  const events = [];
  const initScripts = [];
  const page = {
    route: async () => events.push('page.route'),
    goto: async (u) => { events.push(`goto:${u}`); if (gotoErr) throw gotoErr; return { status: () => 200 }; },
    url: () => finalUrl,
    content: async () => content,
  };
  const context = {
    route: async () => events.push('context.route'),
    routeWebSocket: async () => events.push('context.routeWebSocket'),
    addInitScript: async (s) => initScripts.push(s),
    newPage: async () => page,
    close: async () => events.push('context.close'),
  };
  const browser = {
    newContext: async (o) => { events.push(`newContext:${o && o.serviceWorkers}`); return context; },
    close: async () => events.push('browser.close'),
  };
  return { playwright: { chromium: { launch: async () => { events.push('launch'); return browser; } } }, events, initScripts };
}

describe('GT-F.140 Playwright worker renderer adapter — real loopback HTTP server controls', () => {
  let server;
  let baseUrl;
  let spaHits = 0;

  before(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/ssr') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(SSR_HTML); return; }
      if (req.url === '/spa') { spaHits += 1; res.writeHead(200, { 'content-type': 'text/html' }); res.end(SPA_HTML); return; }
      res.writeHead(404); res.end('not found');
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => { if (server) await new Promise((r) => server.close(r)); });

  it('Control 1: static SSR HTML stays on static_sufficient path without launching Playwright', async () => {
    const fake = makeFakePlaywright();
    const res = await renderUrlForWorkerScan({ url: `${baseUrl}/ssr`, staticHtml: SSR_HTML, allowLoopbackForTest: true, playwright: fake.playwright });
    assert.equal(res.status, 'rendered');
    assert.equal(res.mode, 'static_sufficient');
    assert.equal(res.renderedInWorker, false);
    assert.equal(fake.events.length, 0);
  });

  it('Control 2: JS-hydrated SPA is refused in web_request and rendered/honest in scan_worker', async () => {
    const fake = makeFakePlaywright();
    const webRefused = await renderUrlInWorker({
      url: `${baseUrl}/spa`, staticHtml: SPA_HTML, executionContext: WEB_REQUEST_CONTEXT,
      useDefaultPlaywright: true, allowLoopbackForTest: true, playwrightOpts: { playwright: fake.playwright },
    });
    assert.equal(webRefused.status, 'not_checked');
    assert.equal(webRefused.refused, true);
    assert.equal(webRefused.reason, 'headless_render_forbidden_in_web_request');
    assert.equal(fake.events.length, 0);

    const hitsBefore = spaHits;
    const workerRes = await renderUrlForWorkerScan({ url: `${baseUrl}/spa`, staticHtml: SPA_HTML, executionContext: WORKER_CONTEXT, allowLoopbackForTest: true, timeoutMs: 15_000 });
    if (hasLocalChromium()) {
      assert.equal(workerRes.status, 'rendered');
      assert.equal(workerRes.mode, 'headless_worker');
      assert.equal(workerRes.renderedInWorker, true);
      assert.ok(spaHits > hitsBefore);
      assert.match(workerRes.html, /hydrated client application content/);
      assert.match(workerRes.html, /WebRTC=undefined/);
    } else {
      assert.equal(workerRes.status, 'not_checked');
      assert.equal(workerRes.renderedInWorker, false);
      assert.match(workerRes.reason, /^playwright_unavailable:/);
    }
  });

  it('Control 3: SSRF targets (metadata, loopback, private, file://) are blocked pre-launch before Playwright loads', async () => {
    const fake = makeFakePlaywright();
    const renderer = createPlaywrightUrlRenderer({ playwright: fake.playwright });
    for (const badUrl of ['http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1/', 'http://[::1]/', 'http://10.0.0.1/internal', 'file:///etc/passwd']) {
      const direct = await renderer({ url: badUrl });
      assert.equal(direct.status, 'not_checked', badUrl);
      assert.equal(direct.refused, true, badUrl);
      const workerOut = await renderUrlForWorkerScan({ url: badUrl, staticHtml: SPA_HTML, playwright: fake.playwright });
      assert.equal(workerOut.status, 'not_checked', badUrl);
      assert.equal(workerOut.refused, true, badUrl);
    }
    assert.equal(fake.events.length, 0);
  });

  it('Control 4: route guard, byte cap, WebRTC strip, missing Playwright, finally cleanup, and API boundary', async () => {
    const handlers = [];
    const blocked = await installRenderRouteGuard({ route: async (_p, h) => handlers.push(h) }, 'https://app.example.com', {
      _dnsAdapter: { lookup: async (host) => [{ address: host === 'app.example.com' ? '93.184.216.34' : '10.0.0.5', family: 4 }] },
    });
    const dispatch = async (url, { nav = false, type = 'fetch' } = {}) => {
      let action = null;
      const req = { url: () => url, isNavigationRequest: () => nav, resourceType: () => type, frame: () => ({ parentFrame: () => null }) };
      await handlers[0]({ request: () => req, fallback: () => { action = 'allow'; }, abort: (c) => { action = `abort:${c}`; } }, req);
      return action;
    };
    assert.equal(await dispatch('https://app.example.com/app.js'), 'allow');
    assert.equal(await dispatch('data:text/plain,ok'), 'allow');
    assert.equal(await dispatch('https://evil.example.net/login', { nav: true, type: 'document' }), 'abort:blockedbyclient');
    assert.equal(await dispatch('http://169.254.169.254/latest/meta-data/'), 'abort:blockedbyclient');
    assert.equal(await dispatch('http://127.0.0.1:8080/admin'), 'abort:blockedbyclient');
    assert.equal(await dispatch('file:///etc/passwd'), 'abort:blockedbyclient');
    assert.equal(blocked.length, 4);
    assert.equal(blocked[0].reason, 'cross_origin_redirect');

    const missingPw = await renderUrlForWorkerScan({ url: 'https://app.example.com/spa', staticHtml: SPA_HTML, playwright: null, _dnsAdapter: PUBLIC_DNS });
    assert.equal(missingPw.status, 'not_checked');
    assert.match(missingPw.reason, /^playwright_unavailable:/);

    const bigFake = makeFakePlaywright({ content: LARGE_HTML });
    const tooLarge = await renderUrlForWorkerScan({ url: 'https://app.example.com/spa', staticHtml: SPA_HTML, maxBytes: 256, playwright: bigFake.playwright, _dnsAdapter: PUBLIC_DNS });
    assert.equal(tooLarge.status, 'not_checked');
    assert.equal(tooLarge.reason, 'rendered_html_too_large');
    assert.ok(bigFake.initScripts.includes(WEBRTC_STRIP_SCRIPT));
    assert.ok(bigFake.events.includes('context.close') && bigFake.events.includes('browser.close'));

    const errFake = makeFakePlaywright({ gotoErr: new Error('net::ERR_ABORTED') });
    const errOut = await scanUrlInWorker({ url: 'https://app.example.com/spa', staticHtml: SPA_HTML, playwright: errFake.playwright, _dnsAdapter: PUBLIC_DNS });
    assert.equal(errOut.status, 'not_checked');
    assert.ok(errFake.events.includes('context.close') && errFake.events.includes('browser.close'));

    const stack = [path.join(__dirname, '..', 'website', 'app', 'api')];
    while (stack.length) {
      const dir = stack.pop();
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) stack.push(full);
        else if (/\.(?:ts|tsx|js|mjs)$/.test(e.name)) {
          assert.doesNotMatch(fs.readFileSync(full, 'utf8'), /worker-url-scan|url-render-playwright/, full);
        }
      }
    }
  });
});
