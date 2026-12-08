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
const VICTIM_SECRET = 'TOP_SECRET_VICTIM_PAYLOAD_GT_F140';
const PUBLIC_DNS = { lookup: async () => [{ address: '93.184.216.34', family: 4 }] };

function hasLocalChromium() {
  const pw = resolvePlaywright();
  if (!pw || !pw.chromium || typeof pw.chromium.executablePath !== 'function') return false;
  try { return fs.existsSync(pw.chromium.executablePath()); } catch { return false; }
}

function makeFakePlaywright({ content = SSR_HTML, gotoErr = null, contentErr = null, finalUrl = 'https://app.example.com/spa', onLaunch, onGoto } = {}) {
  const events = [], initScripts = [], routeHandlers = [];
  const page = {
    route: async () => events.push('page.route'),
    goto: async (u) => { events.push(`goto:${u}`); if (onGoto) await onGoto(routeHandlers); if (gotoErr) throw gotoErr; return { status: () => 200 }; },
    url: () => finalUrl, content: async () => { if (contentErr) throw contentErr; return content; },
  };
  const context = {
    on: (ev) => events.push(`context.on:${ev}`), route: async (_p, h) => { events.push('context.route'); routeHandlers.push(h); },
    routeWebSocket: async () => events.push('context.routeWebSocket'), addInitScript: async (s) => initScripts.push(s),
    newPage: async () => page, close: async () => events.push('context.close'),
  };
  const browser = { newContext: async (o) => { events.push(`newContext:${o && o.serviceWorkers}`); return context; }, close: async () => events.push('browser.close') };
  return { playwright: { chromium: { launch: async () => { events.push('launch'); if (onLaunch) onLaunch(); return browser; } } }, events, initScripts };
}

describe('GT-F.140 Playwright worker renderer adapter — real loopback HTTP + SSRF controls', () => {
  let attacker, victim, attackerUrl, victimPort, spaHits = 0, victimHits = [], wsUpgradeHits = 0, postTarget = null;

  before(async () => {
    victim = http.createServer((req, res) => {
      victimHits.push(req.url);
      if (req.url === '/bounce-back') { res.writeHead(302, { location: `${attackerUrl}/spa` }); res.end(); return; }
      res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' });
      res.end(VICTIM_SECRET);
    });
    victim.on('upgrade', (_req, socket) => { wsUpgradeHits += 1; socket.destroy(); });
    await new Promise((r) => victim.listen(0, '127.0.0.1', r));
    victimPort = victim.address().port;
    const victimBase = `http://127.0.0.1:${victimPort}`;
    const redirects = { '/same-origin-redir': '/spa', '/redir-victim': `${victimBase}/secret`, '/boomerang': `${victimBase}/bounce-back`, '/bounce': `${victimBase}/secret`, '/post-redir': '/post-target' };
    const pages = {
      '/ssr': SSR_HTML,
      '/subresource-ssrf': '<!doctype html><html><body><div id="root">safe rendered page content without leaked victim secrets at all</div><img src="/bounce"><iframe src="/bounce"></iframe><div id="leak"></div><script>fetch("/bounce").then(r=>r.text()).then(t=>{document.getElementById("leak").textContent=t;}).catch(()=>{});</script></body></html>',
      '/ws-ssrf': `<!doctype html><html><body><div id="root">websocket probe page content rendered inside scan worker cleanly</div><script>try{new WebSocket("ws://127.0.0.1:${victimPort}/ws-probe");}catch{}</script></body></html>`,
      '/popup-worker-ssrf': `<!doctype html><html><body><div id="out"></div><script>const r1=window.open("/redir-victim","_blank"),r2=window.open("${victimBase}/popup","_blank");try{new Worker("/w.js");}catch{}try{new SharedWorker("/w.js");}catch{}const f=document.createElement("iframe");document.body.appendChild(f);try{f.contentWindow.open("${victimBase}/if-pop","_blank");}catch{}try{new f.contentWindow.Worker("/w.js");}catch{}document.getElementById("out").textContent=[String(r1),String(r2),typeof Worker,typeof SharedWorker].join(",");</script></body></html>`,
      '/anchor-popup': '<!doctype html><html><body><a id="p" href="/redir-victim" target="_blank">p</a><script>document.getElementById("p").click();</script></body></html>',
      '/post-page': '<!doctype html><html><body><div id="p"></div><script>fetch("/post-redir",{method:"POST",headers:{"content-type":"application/json"},body:"{\\"a\\":1}"}).then(r=>r.text()).then(t=>{document.getElementById("p").textContent=t;});</script></body></html>',
    };
    attacker = http.createServer((req, res) => {
      if (req.url === '/spa') { spaHits += 1; res.writeHead(200, { 'content-type': 'text/html' }); res.end(SPA_HTML); return; }
      if (req.url === '/post-target') { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => { postTarget = { method: req.method, headers: req.headers, body: Buffer.concat(c).toString('utf8') }; res.writeHead(200, { 'content-type': 'text/plain' }); res.end('post-ok'); }); return; }
      if (req.url === '/w.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); res.end(`new WebSocket("ws://127.0.0.1:${victimPort}/worker-ws");`); return; }
      if (redirects[req.url]) { res.writeHead(302, { location: redirects[req.url] }); res.end(); return; }
      if (pages[req.url]) { res.writeHead(200, { 'content-type': 'text/html' }); res.end(pages[req.url]); return; }
      res.writeHead(404); res.end('not found');
    });
    await new Promise((r) => attacker.listen(0, '127.0.0.1', r));
    attackerUrl = `http://127.0.0.1:${attacker.address().port}`;
  });

  after(async () => {
    if (attacker) await new Promise((r) => attacker.close(r));
    if (victim) await new Promise((r) => victim.close(r));
  });

  it('Control 1: static SSR stays static_sufficient and worker-url-scan always refuses loopback', async () => {
    const fake = makeFakePlaywright();
    const res = await renderUrlForWorkerScan({ url: 'https://app.example.com/ssr', staticHtml: SSR_HTML, playwright: fake.playwright });
    assert.deepEqual([res.status, res.mode, res.renderedInWorker], ['rendered', 'static_sufficient', false]);
    for (const fn of [renderUrlForWorkerScan, scanUrlInWorker]) {
      const blocked = await fn({ url: `${attackerUrl}/spa`, staticHtml: SPA_HTML, allowLoopbackForTest: true, playwright: fake.playwright });
      assert.deepEqual([blocked.status, blocked.refused, blocked.reason], ['not_checked', true, 'unsafe_private_host']);
    }
    assert.equal(fake.events.length, 0);
  });

  it('Control 2: SPA refused in web_request, rendered in scan_worker, and 3xx/WS SSRF to victim port hits 0', async () => {
    const fake = makeFakePlaywright();
    const webRefused = await renderUrlInWorker({
      url: `${attackerUrl}/spa`, staticHtml: SPA_HTML, executionContext: WEB_REQUEST_CONTEXT,
      useDefaultPlaywright: true, allowLoopbackForTest: true, playwrightOpts: { playwright: fake.playwright },
    });
    assert.deepEqual([webRefused.status, webRefused.refused, webRefused.reason], ['not_checked', true, 'headless_render_forbidden_in_web_request']);
    assert.equal(fake.events.length, 0);

    const hitsBefore = spaHits;
    const workerRes = await renderUrlInWorker({
      url: `${attackerUrl}/spa`, staticHtml: SPA_HTML, executionContext: WORKER_CONTEXT,
      useDefaultPlaywright: true, allowLoopbackForTest: true, timeoutMs: 15_000,
    });
    if (!hasLocalChromium()) {
      assert.equal(workerRes.status, 'not_checked');
      assert.match(workerRes.reason, /^playwright_unavailable:/);
      return;
    }
    assert.deepEqual([workerRes.status, workerRes.mode], ['rendered', 'headless_worker']);
    assert.ok(spaHits > hitsBefore);
    assert.match(workerRes.html, /hydrated client application content/);
    assert.match(workerRes.html, /WebRTC=undefined/);

    const direct = createPlaywrightUrlRenderer({ allowLoopbackForTest: true });
    assert.match((await direct({ url: `${attackerUrl}/same-origin-redir`, timeoutMs: 15_000 })).html, /hydrated client application content/);

    victimHits = []; wsUpgradeHits = 0;
    for (const p of ['/redir-victim', '/boomerang']) {
      const r = await direct({ url: `${attackerUrl}${p}`, timeoutMs: 15_000 });
      assert.deepEqual([r.status, r.refused, r.reason], ['not_checked', true, 'cross_origin_redirect'], p);
    }
    const subRes = await direct({ url: `${attackerUrl}/subresource-ssrf`, timeoutMs: 15_000 });
    assert.ok(typeof subRes.html === 'string' && !subRes.html.includes(VICTIM_SECRET) && subRes.blockedRequests.length >= 3);

    const wsRes = await direct({ url: `${attackerUrl}/ws-ssrf`, timeoutMs: 15_000 });
    assert.ok(typeof wsRes.html === 'string' && wsRes.blockedRequests.some((b) => b.url.includes('/ws-probe')));
    const pwRes = await direct({ url: `${attackerUrl}/popup-worker-ssrf`, timeoutMs: 15_000 });
    assert.match(pwRes.html, /null,null,undefined,undefined/);
    await direct({ url: `${attackerUrl}/anchor-popup`, timeoutMs: 15_000 });
    const postRes = await direct({ url: `${attackerUrl}/post-page`, timeoutMs: 15_000 });
    assert.deepEqual([postRes.html.includes('post-ok'), postTarget?.method, postTarget?.body, postTarget?.headers['content-type'], postTarget?.headers['content-length']], [true, 'GET', '', undefined, undefined]);
    assert.deepEqual(victimHits, []);
    assert.equal(wsUpgradeHits, 0);
  });

  it('Control 3: pre-launch SSRF, abort before/after launch, structured errors, and missing Playwright', async () => {
    const fake = makeFakePlaywright();
    const renderer = createPlaywrightUrlRenderer({ playwright: fake.playwright });
    for (const badUrl of ['http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1/', 'http://[::1]/', 'http://10.0.0.1/internal', 'file:///etc/passwd']) {
      const direct = await renderer({ url: badUrl });
      assert.deepEqual([direct.status, direct.refused], ['not_checked', true], badUrl);
    }
    const preAbort = new AbortController(); preAbort.abort();
    assert.equal((await createPlaywrightUrlRenderer({ playwright: fake.playwright, _dnsAdapter: PUBLIC_DNS })({ url: 'https://app.example.com/spa', signal: preAbort.signal })).reason, 'render_aborted');
    assert.equal(fake.events.length, 0);

    const midAbort = new AbortController();
    const midFake = makeFakePlaywright({ onLaunch: () => midAbort.abort() });
    assert.equal((await createPlaywrightUrlRenderer({ playwright: midFake.playwright, _dnsAdapter: PUBLIC_DNS })({ url: 'https://app.example.com/spa', signal: midAbort.signal })).reason, 'render_aborted');
    assert.ok(midFake.events.includes('browser.close'));

    for (const errFake of [makeFakePlaywright({ gotoErr: new Error('net::ERR_ABORTED') }), makeFakePlaywright({ contentErr: new Error('target closed') })]) {
      const directErr = await createPlaywrightUrlRenderer({ playwright: errFake.playwright, _dnsAdapter: PUBLIC_DNS })({ url: 'https://app.example.com/spa' });
      assert.deepEqual([directErr.status, directErr.refused], ['not_checked', false]);
      assert.match(directErr.reason, /^render_error:/);
      assert.ok(errFake.events.includes('context.close') && errFake.events.includes('browser.close'));
    }
    assert.match((await renderUrlForWorkerScan({ url: 'https://app.example.com/spa', staticHtml: SPA_HTML, playwright: null, _dnsAdapter: PUBLIC_DNS })).reason, /^playwright_unavailable:/);
  });

  it('Control 4: route guard (3xx, credentials, data:/about:), byte cap, WebRTC strip, and API boundary', async () => {
    const handlers = [];
    const blocked = await installRenderRouteGuard({ route: async (_p, h) => handlers.push(h) }, 'https://app.example.com', {
      _dnsAdapter: { lookup: async (host) => [{ address: host === 'app.example.com' ? '93.184.216.34' : '10.0.0.5', family: 4 }] },
    });
    const dispatch = async (url, { nav = false, type = 'fetch', method = 'GET', headers = {}, hops = null, hopStatus = 200, hopLocation = null } = {}) => {
      let action = null, hopIdx = 0;
      const fetched = [];
      const req = { url: () => url, method: () => method, headers: () => headers, isNavigationRequest: () => nav, resourceType: () => type, frame: () => ({ parentFrame: () => null }) };
      await handlers[0]({
        request: () => req, fallback: () => { action = 'fallback'; }, fulfill: async () => { action = 'fulfill'; }, abort: (c) => { action = `abort:${c}`; },
        fetch: async (opts) => { fetched.push(opts); const h = hops ? (hops[hopIdx++] || { s: 200 }) : { s: hopStatus, l: hopLocation }; return { status: () => h.s, headers: () => (h.l ? { location: h.l } : {}) }; },
      }, req);
      return { action, fetched };
    };
    assert.equal((await dispatch('https://app.example.com/app.js')).action, 'fulfill');
    assert.equal((await dispatch('https://user:pass@app.example.com/secret')).action, 'abort:blockedbyclient');
    assert.equal((await dispatch('data:text/plain,ok')).action, 'fallback');
    assert.equal((await dispatch('about:blank', { nav: true, type: 'document' })).action, 'fallback');
    assert.equal((await dispatch('data:text/html,<h1>x</h1>', { nav: true, type: 'document' })).action, 'abort:blockedbyclient');
    assert.equal((await dispatch('https://app.example.com/go', { nav: true, type: 'document', hopStatus: 302, hopLocation: 'http://169.254.169.254/latest' })).action, 'abort:blockedbyclient');
    assert.equal(blocked.blockedRedirectReason, 'cross_origin_redirect');
    assert.equal((await dispatch('http://127.0.0.1:8080/admin')).action, 'abort:blockedbyclient');
    assert.equal((await dispatch('file:///etc/passwd')).action, 'abort:blockedbyclient');
    const postDowngrade = await dispatch('https://app.example.com/submit', { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': '12', 'x-ok': '1' }, hops: [{ s: 302, l: '/done' }, { s: 200 }] });
    assert.deepEqual([postDowngrade.action, postDowngrade.fetched[1].method, postDowngrade.fetched[1].postData, postDowngrade.fetched[1].headers], ['fulfill', 'GET', '', { 'x-ok': '1' }]);

    const timeoutErr = Object.assign(new Error('Navigation timeout'), { name: 'TimeoutError' });
    const timeoutFake = makeFakePlaywright({ gotoErr: timeoutErr, onGoto: async (hs) => hs[0]({ request: () => ({ url: () => 'http://127.0.0.1/x', isNavigationRequest: () => false, resourceType: () => 'image', frame: () => ({ parentFrame: () => null }) }), abort: () => {} }) });
    assert.equal((await createPlaywrightUrlRenderer({ playwright: timeoutFake.playwright, _dnsAdapter: PUBLIC_DNS })({ url: 'https://app.example.com/spa' })).reason, 'render_timeout');

    const bigFake = makeFakePlaywright({ content: LARGE_HTML });
    assert.equal((await renderUrlForWorkerScan({ url: 'https://app.example.com/spa', staticHtml: SPA_HTML, maxBytes: 256, playwright: bigFake.playwright, _dnsAdapter: PUBLIC_DNS })).reason, 'rendered_html_too_large');
    assert.ok(bigFake.initScripts.includes(WEBRTC_STRIP_SCRIPT) && bigFake.events.includes('context.route') && bigFake.events.includes('context.on:page') && bigFake.events.includes('context.close') && bigFake.events.includes('browser.close'));

    for (let dir, stack = [path.join(__dirname, '..', 'website', 'app', 'api')]; (dir = stack.pop());) {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) stack.push(full);
        else if (/\.(?:ts|tsx|js|mjs)$/.test(e.name)) assert.doesNotMatch(fs.readFileSync(full, 'utf8'), /worker-url-scan|url-render-playwright/, full);
      }
    }
  });
});
