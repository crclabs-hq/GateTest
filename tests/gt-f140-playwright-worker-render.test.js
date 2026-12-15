'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), http = require('node:http'), path = require('node:path');
const { renderUrlInWorker, WORKER_CONTEXT, WEB_REQUEST_CONTEXT } = require('../src/core/url-render-worker');
const { WEBRTC_STRIP_SCRIPT, resolvePlaywright, installRenderRouteGuard, createPlaywrightUrlRenderer } = require('../src/core/url-render-playwright');
const { renderUrlForWorkerScan, scanUrlInWorker } = require('../website/app/lib/worker-url-scan');
const { requiredFlag } = require('./helpers/required-in-ci');

const SSR_HTML = '<!doctype html><html><head><title>Static SSR Guide</title></head><body><main><h1>Static SSR Guide</h1><p>This server-rendered document ships complete visible documentation directly in HTML without requiring headless browser JavaScript execution.</p></main></body></html>';
const SPA_HTML = '<!doctype html><html><head><title>SPA Shell</title></head><body><div id="root"></div><script>document.getElementById("root").textContent="hydrated client application content rendered inside scan worker with WebRTC=" + typeof window.RTCPeerConnection;</script></body></html>';
const LARGE_HTML = `<!doctype html><html><body><main>${'x'.repeat(2048)}</main></body></html>`;
const VICTIM_SECRET = 'TOP_SECRET_VICTIM_PAYLOAD_GT_F140';
const PUBLIC_DNS = { lookup: async () => [{ address: '93.184.216.34', family: 4 }] };
const readBody = (req, cb) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => cb(Buffer.concat(c).toString('utf8'))); };
const hasLocalChromium = () => {
  if (requiredFlag('GATETEST_REQUIRE_BROWSER', process.env, { required: 'browser tests must run', optional: 'they may skip' })) return true;
  const pw = resolvePlaywright();
  try {
    const exe = pw?.chromium?.executablePath && pw.chromium.executablePath();
    if (exe && fs.existsSync(exe)) return true;
    let cur = exe ? path.dirname(exe) : '';
    let rev = null;
    while (cur && cur !== path.dirname(cur)) {
      const m = /^chromium-(\d+)$/.exec(path.basename(cur));
      if (m) { rev = m[1]; cur = path.dirname(cur); break; }
      cur = path.dirname(cur);
    }
    const pwDir = process.env.PLAYWRIGHT_BROWSERS_PATH || (rev ? cur : '');
    const re = rev ? new RegExp(`^chromium(?:_headless_shell)?-${rev}$`) : /^chromium(?:_headless_shell)?-/;
    if (pwDir && fs.existsSync(pwDir) && fs.readdirSync(pwDir).some((d) => re.test(d))) return true;
  } catch (err) { if (err) return false; } // error-ok — probe fallback when Playwright binary path is absent
  return false;
};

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
  let attacker, victim, attackerUrl, victimBase, victimPort, spaHits = 0, victimHits = [], wsUpgradeHits = 0, postTarget = null, xorigLand = null, adminHit = null, checkOmit = null, xorig307Hits = 0;

  before(async () => {
    victim = http.createServer((req, res) => {
      victimHits.push(req.url);
      if (req.url === '/bounce-back') { res.writeHead(302, { location: `${attackerUrl}/spa` }); res.end(); return; }
      if (req.url === '/boom-back') { res.writeHead(302, { location: `${attackerUrl}/admin`, 'set-cookie': 'b_hop=leak; Path=/' }); res.end(); return; }
      if (req.url === '/xorig-307') { xorig307Hits += 1; res.writeHead(200); res.end('leaked-307'); return; }
      if (req.url === '/set-b') { res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': attackerUrl, 'access-control-allow-credentials': 'true', 'set-cookie': 'b_direct=1; Path=/' }); res.end('setb-ok'); return; }
      if (req.url === '/check-omit') { checkOmit = { headers: req.headers }; res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' }); res.end('omit-ok'); return; }
      if (req.url === '/xorig-land') { readBody(req, (body) => { xorigLand = { method: req.method, headers: req.headers, body }; res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*', 'set-cookie': 'b_injected=1; Path=/' }); res.end('xorig-ok'); }); return; }
      res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' }); res.end(VICTIM_SECRET);
    });
    victim.on('upgrade', (_req, socket) => { wsUpgradeHits += 1; socket.destroy(); });
    await new Promise((r) => victim.listen(0, '127.0.0.1', r));
    victimPort = victim.address().port; victimBase = `http://127.0.0.1:${victimPort}`;
    const redirects = { '/same-origin-redir': '/spa', '/redir-victim': `${victimBase}/secret`, '/boomerang': `${victimBase}/bounce-back`, '/bounce': `${victimBase}/secret`, '/post-redir': '/post-target', '/xorig-post': `${victimBase}/xorig-land`, '/xorig-boom': `${victimBase}/boom-back`, '/xorig-307': `${victimBase}/xorig-307` };
    const pages = {
      '/ssr': SSR_HTML,
      '/subresource-ssrf': '<!doctype html><html><body><div id="root">safe rendered page content without leaked victim secrets at all</div><img src="/bounce"><iframe src="/bounce"></iframe><div id="leak"></div><script>fetch("/bounce").then(r=>r.text()).then(t=>{document.getElementById("leak").textContent=t;}).catch(()=>{});</script></body></html>',
      '/ws-ssrf': `<!doctype html><html><body><div id="root">websocket probe page content rendered inside scan worker cleanly</div><script>try{new WebSocket("ws://127.0.0.1:${victimPort}/ws-probe");}catch{}</script></body></html>`,
      '/popup-worker-ssrf': `<!doctype html><html><body><div id="out"></div><script>const r1=window.open("/redir-victim","_blank"),r2=window.open("${victimBase}/popup","_blank");try{new Worker("/w.js");}catch{}try{new SharedWorker("/w.js");}catch{}const f=document.createElement("iframe");document.body.appendChild(f);try{f.contentWindow.open("${victimBase}/if-pop","_blank");}catch{}try{new f.contentWindow.Worker("/w.js");}catch{}document.getElementById("out").textContent=[String(r1),String(r2),typeof Worker,typeof SharedWorker].join(",");</script></body></html>`,
      '/anchor-popup': '<!doctype html><html><body><a id="p" href="/redir-victim" target="_blank">p</a><script>document.getElementById("p").click();</script></body></html>',
      '/post-page': '<!doctype html><html><body><div id="p"></div><script>fetch("/post-redir",{method:"POST",headers:{"content-type":"application/json"},body:"{\\"a\\":1}"}).then(r=>r.text()).then(t=>{document.getElementById("p").textContent=t;});</script></body></html>',
      '/xorig-page': `<!doctype html><html><body><div id="x"></div><script>const o={method:"POST",headers:{authorization:"Bearer tok","x-api-key":"k1","x-csrf-token":"c1","content-type":"application/json"},body:"{\\"x\\":1}"};Promise.all([fetch("/xorig-post",o).then(r=>r.text()),fetch("/xorig-boom",o).then(r=>r.text()),fetch("/xorig-307",o).then(r=>r.text()).catch(()=>"307-blocked"),fetch("${victimBase}/set-b",{credentials:"include"}).then(()=>fetch("${victimBase}/check-omit",{credentials:"omit"})).then(r=>r.text())]).then((v)=>{document.getElementById("x").textContent=[...v,document.cookie].join("|");});</script></body></html>`,
    };
    attacker = http.createServer((req, res) => {
      if (req.url === '/spa') { spaHits += 1; res.writeHead(200, { 'content-type': 'text/html' }); res.end(SPA_HTML); return; }
      if (req.url === '/post-target') { readBody(req, (body) => { postTarget = { method: req.method, headers: req.headers, body }; res.writeHead(200, { 'content-type': 'text/plain' }); res.end('post-ok'); }); return; }
      if (req.url === '/admin') { readBody(req, (body) => { adminHit = { method: req.method, headers: req.headers, body }; res.writeHead(200, { 'content-type': 'text/plain' }); res.end('admin-ok'); }); return; }
      if (req.url === '/w.js') { res.writeHead(200, { 'content-type': 'application/javascript' }); res.end(`new WebSocket("ws://127.0.0.1:${victimPort}/worker-ws");`); return; }
      if (redirects[req.url]) { res.writeHead(req.url === '/xorig-307' ? 307 : 302, { location: redirects[req.url], ...(req.url.startsWith('/xorig-') ? { 'set-cookie': 'hop0=leak; Path=/' } : {}) }); res.end(); return; }
      if (pages[req.url]) { res.writeHead(200, { 'content-type': 'text/html', ...(req.url === '/xorig-page' ? { 'set-cookie': 'sid=topsecret; Path=/' } : {}) }); res.end(pages[req.url]); return; }
      res.writeHead(404); res.end('not found');
    });
    await new Promise((r) => attacker.listen(0, '127.0.0.1', r));
    attackerUrl = `http://127.0.0.1:${attacker.address().port}`;
  });
  after(async () => { await Promise.all([attacker, victim].filter(Boolean).map((s) => new Promise((r) => s.close(r)))); });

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

  it('Control 2: SPA worker render, 3xx/WS SSRF isolation, and real-Chromium cross-origin/boomerang header+cookie stripping', async () => {
    const fake = makeFakePlaywright();
    const webRefused = await renderUrlInWorker({ url: `${attackerUrl}/spa`, staticHtml: SPA_HTML, executionContext: WEB_REQUEST_CONTEXT, useDefaultPlaywright: true, allowLoopbackForTest: true, playwrightOpts: { playwright: fake.playwright } });
    assert.deepEqual([webRefused.status, webRefused.refused, webRefused.reason, fake.events.length], ['not_checked', true, 'headless_render_forbidden_in_web_request', 0]);
    const hitsBefore = spaHits;
    const workerRes = await renderUrlInWorker({ url: `${attackerUrl}/spa`, staticHtml: SPA_HTML, executionContext: WORKER_CONTEXT, useDefaultPlaywright: true, allowLoopbackForTest: true, timeoutMs: 15_000 });
    if (!hasLocalChromium()) { assert.equal(workerRes.status, 'not_checked'); assert.match(workerRes.reason, /^playwright_unavailable:/); return; }
    assert.deepEqual([workerRes.status, workerRes.mode, spaHits > hitsBefore], ['rendered', 'headless_worker', true]);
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
    assert.match((await direct({ url: `${attackerUrl}/popup-worker-ssrf`, timeoutMs: 15_000 })).html, /null,null,undefined,undefined/);
    await direct({ url: `${attackerUrl}/anchor-popup`, timeoutMs: 15_000 });
    const postRes = await direct({ url: `${attackerUrl}/post-page`, timeoutMs: 15_000 });
    assert.deepEqual([postRes.html.includes('post-ok'), postTarget?.method, postTarget?.body, postTarget?.headers['content-type'], postTarget?.headers['content-length']], [true, 'GET', '', undefined, undefined]);
    assert.deepEqual([victimHits, wsUpgradeHits], [[], 0]);
    const xorig = createPlaywrightUrlRenderer({ allowLoopbackForTest: true, _extraLoopbackOriginsForTest: [victimBase] });
    assert.equal((await xorig({ url: `${attackerUrl}/redir-victim`, timeoutMs: 15_000 })).reason, 'cross_origin_redirect');
    const xRes = await xorig({ url: `${attackerUrl}/xorig-page`, timeoutMs: 15_000 });
    assert.ok(xRes.html.includes('xorig-ok|admin-ok|307-blocked|omit-ok') && !xRes.html.includes('b_injected') && !xRes.html.includes('b_direct'));
    assert.deepEqual([xorig307Hits, xRes.blockedRequests.some((b) => b.url === `${victimBase}/xorig-307` && b.reason === 'cross_origin_unsafe_method'), checkOmit !== null, checkOmit?.headers.cookie], [0, true, true, undefined]);
    for (const hit of [xorigLand, adminHit]) {
      assert.deepEqual([hit?.method, hit?.body, hit?.headers.authorization, hit?.headers['proxy-authorization'], hit?.headers['x-api-key'], hit?.headers['x-csrf-token'], hit?.headers.referer, hit?.headers.origin, hit?.headers.cookie, hit?.headers['content-type'], hit?.headers['content-length']], ['GET', '', undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
    }
  });

  it('Control 3: pre-launch SSRF, abort before/after launch, structured errors, and missing Playwright', async () => {
    const fake = makeFakePlaywright(), renderer = createPlaywrightUrlRenderer({ playwright: fake.playwright });
    for (const badUrl of ['http://169.254.169.254/latest/meta-data/', 'http://127.0.0.1/', 'http://[::1]/', 'http://10.0.0.1/internal', 'file:///etc/passwd']) {
      const direct = await renderer({ url: badUrl });
      assert.deepEqual([direct.status, direct.refused], ['not_checked', true], badUrl);
    }
    const preAbort = new AbortController(); preAbort.abort();
    assert.equal((await createPlaywrightUrlRenderer({ playwright: fake.playwright, _dnsAdapter: PUBLIC_DNS })({ url: 'https://app.example.com/spa', signal: preAbort.signal })).reason, 'render_aborted');
    assert.equal(fake.events.length, 0);
    const midAbort = new AbortController(), midFake = makeFakePlaywright({ onLaunch: () => midAbort.abort() });
    assert.equal((await createPlaywrightUrlRenderer({ playwright: midFake.playwright, _dnsAdapter: PUBLIC_DNS })({ url: 'https://app.example.com/spa', signal: midAbort.signal })).reason, 'render_aborted');
    assert.ok(midFake.events.includes('browser.close'));
    for (const errFake of [makeFakePlaywright({ gotoErr: new Error('net::ERR_ABORTED') }), makeFakePlaywright({ contentErr: new Error('target closed') })]) {
      const directErr = await createPlaywrightUrlRenderer({ playwright: errFake.playwright, _dnsAdapter: PUBLIC_DNS })({ url: 'https://app.example.com/spa' });
      assert.deepEqual([directErr.status, directErr.refused, /^render_error:/.test(directErr.reason), errFake.events.includes('context.close'), errFake.events.includes('browser.close')], ['not_checked', false, true, true, true]);
    }
    assert.match((await renderUrlForWorkerScan({ url: 'https://app.example.com/spa', staticHtml: SPA_HTML, playwright: null, _dnsAdapter: PUBLIC_DNS })).reason, /^playwright_unavailable:/);
  });

  it('Control 4: route guard (3xx, strict cross-origin allowlist, boomerang latch, cookieless ctx), byte cap, WebRTC strip, API boundary', async () => {
    const handlers = [], cookielessCalls = [];
    let activeHops = null, hopIdx = 0, disposed = 0;
    const nextRes = () => { const h = activeHops[hopIdx++] || { s: 200 }; return { status: () => h.s, headers: () => (h.l ? { location: h.l } : {}) }; };
    const dns = { lookup: async (host) => [{ address: host === 'app.example.com' || host === 'cdn.example.net' ? '93.184.216.34' : '10.0.0.5', family: 4 }] };
    const blocked = await installRenderRouteGuard({ route: async (_p, h) => handlers.push(h) }, 'https://app.example.com', {
      _dnsAdapter: dns,
      createCookielessRequest: async () => ({ fetch: async (u, o) => { cookielessCalls.push({ u, o }); return nextRes(); }, dispose: async () => { disposed += 1; } }),
    });
    const dispatch = async (url, { nav = false, type = 'fetch', method = 'GET', headers = {}, hops = null, hopStatus = 200, hopLocation = null, handler = handlers[0] } = {}) => {
      let action = null; const fetched = [];
      activeHops = hops || [{ s: hopStatus, l: hopLocation }]; hopIdx = 0;
      const req = { url: () => url, method: () => method, headers: () => headers, postDataBuffer: () => Buffer.from('p=1'), isNavigationRequest: () => nav, resourceType: () => type, frame: () => ({ parentFrame: () => null }) };
      await handler({ request: () => req, fallback: () => { action = 'fallback'; }, fulfill: async () => { action = 'fulfill'; }, abort: (c) => { action = `abort:${c}`; }, fetch: async (o) => { fetched.push(o); return nextRes(); } }, req);
      return { action, fetched };
    };
    const checkUrls = [
      ['https://app.example.com/app.js'], ['https://user:pass@app.example.com/secret'], ['data:text/plain,ok'],
      ['about:blank', { nav: true, type: 'document' }], ['data:text/html,<h1>x</h1>', { nav: true, type: 'document' }],
      ['https://app.example.com/go', { nav: true, type: 'document', hopStatus: 302, hopLocation: 'http://169.254.169.254/latest' }],
      ['http://127.0.0.1:8080/admin'], ['file:///etc/passwd'],
    ];
    const actions = []; for (const [u, o] of checkUrls) actions.push((await dispatch(u, o)).action);
    assert.deepEqual([...actions, blocked.blockedRedirectReason], ['fulfill', 'abort:blockedbyclient', 'fallback', 'fallback', 'abort:blockedbyclient', 'abort:blockedbyclient', 'abort:blockedbyclient', 'abort:blockedbyclient', 'cross_origin_redirect']);
    const postDowngrade = await dispatch('https://app.example.com/submit', { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': '12', 'x-ok': '1' }, hops: [{ s: 302, l: '/done' }, { s: 200 }] });
    assert.deepEqual([postDowngrade.action, postDowngrade.fetched[1].method, postDowngrade.fetched[1].postData, postDowngrade.fetched[1].headers], ['fulfill', 'GET', '', { 'x-ok': '1' }]);
    const secretHdrs = { accept: '*/*', 'accept-language': 'en', 'user-agent': 'UA', authorization: 'Bearer x', 'proxy-authorization': 'Basic y', cookie: 'sid=1', referer: 'https://app.example.com/', origin: 'https://app.example.com', 'x-api-key': 'k', 'content-type': 'text/plain; charset=utf-8' };
    const pre307 = cookielessCalls.length;
    for (const [u, o] of [
      ['https://app.example.com/p', { method: 'POST', headers: secretHdrs, hops: [{ s: 307, l: 'https://cdn.example.net/r' }, { s: 200 }] }],
      ['https://app.example.com/p', { method: 'POST', headers: { ...secretHdrs, 'content-type': 'application/json' }, hops: [{ s: 307, l: 'https://cdn.example.net/r' }, { s: 200 }] }],
      ['https://cdn.example.net/direct-post', { method: 'POST', headers: secretHdrs }],
    ]) assert.equal((await dispatch(u, o)).action, 'abort:blockedbyclient');
    assert.equal(cookielessCalls.length, pre307);
    const directGet = await dispatch('https://cdn.example.net/direct-get', { headers: secretHdrs });
    assert.deepEqual([directGet.action, directGet.fetched.length, cookielessCalls.at(-1).u, cookielessCalls.at(-1).o.headers], ['fulfill', 0, 'https://cdn.example.net/direct-get', { accept: '*/*', 'accept-language': 'en', 'user-agent': 'UA' }]);
    const cBefore = cookielessCalls.length, dBefore = disposed;
    assert.equal((await dispatch('https://app.example.com/a', { method: 'POST', headers: secretHdrs, hops: [{ s: 302, l: 'https://cdn.example.net/b' }, { s: 302, l: 'https://app.example.com/admin' }, { s: 200 }] })).action, 'fulfill');
    assert.deepEqual([cookielessCalls.length - cBefore, disposed - dBefore, cookielessCalls.at(-1).u, cookielessCalls.at(-1).o.headers], [2, 2, 'https://app.example.com/admin', { accept: '*/*', 'accept-language': 'en', 'user-agent': 'UA' }]);
    const noCtxHandlers = [];
    await installRenderRouteGuard({ route: async (_p, h) => noCtxHandlers.push(h) }, 'https://app.example.com', { _dnsAdapter: dns });
    assert.equal((await dispatch('https://app.example.com/a', { hops: [{ s: 302, l: 'https://cdn.example.net/b' }, { s: 200 }], handler: noCtxHandlers[0] })).action, 'abort:blockedbyclient');
    const tarpitFake = makeFakePlaywright({ gotoErr: new Error('net::ERR_FAILED'), onGoto: async (hs) => hs.at(-1)({ request: () => ({ url: () => 'https://app.example.com/spa', method: () => 'GET', headers: () => ({}), isNavigationRequest: () => true, resourceType: () => 'document', frame: () => ({ parentFrame: () => null }) }), fetch: async () => { throw new Error('apiRequestContext.fetch: Timeout 100ms exceeded.'); }, fulfill: async () => {}, abort: () => {} }) });
    const timeoutFake = makeFakePlaywright({ gotoErr: Object.assign(new Error('Navigation timeout'), { name: 'TimeoutError' }), onGoto: async (hs) => hs[0]({ request: () => ({ url: () => 'http://127.0.0.1/x', isNavigationRequest: () => false, resourceType: () => 'image', frame: () => ({ parentFrame: () => null }) }), abort: () => {} }) });
    for (const f of [timeoutFake, tarpitFake]) assert.equal((await createPlaywrightUrlRenderer({ playwright: f.playwright, _dnsAdapter: PUBLIC_DNS })({ url: 'https://app.example.com/spa' })).reason, 'render_timeout');
    const bigFake = makeFakePlaywright({ content: LARGE_HTML });
    assert.equal((await renderUrlForWorkerScan({ url: 'https://app.example.com/spa', staticHtml: SPA_HTML, maxBytes: 256, playwright: bigFake.playwright, _dnsAdapter: PUBLIC_DNS })).reason, 'rendered_html_too_large');
    assert.ok(bigFake.initScripts.includes(WEBRTC_STRIP_SCRIPT) && ['context.route', 'context.on:page', 'context.close', 'browser.close'].every((e) => bigFake.events.includes(e)));
    for (let dir, stack = [path.join(__dirname, '..', 'website', 'app', 'api')]; (dir = stack.pop());) {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const full = path.join(dir, e.name); if (e.isDirectory()) stack.push(full); else if (/\.(?:ts|tsx|js|mjs)$/.test(e.name)) assert.doesNotMatch(fs.readFileSync(full, 'utf8'), /worker-url-scan|url-render-playwright/, full); }
    }
  });
});
