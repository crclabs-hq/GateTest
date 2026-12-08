'use strict';

/**
 * GT-F.109: what context.route cannot see. A WebSocket and a service worker's fetch both bypass
 * it, so a hosted context blocks service workers and routes every WebSocket through the same
 * verdict as an HTTP request. The browser helpers guard unless the caller says hosted:false.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { guardBrowser, guardBrowserContext, withBlockedServiceWorkers } = require('../src/core/ssrf-guard');
const { stabilisedContext } = require('../src/core/playwright-stability');
const { captureUrlScreenshot } = require('../src/core/screenshot-capture');

const DNS = { lookup: async (host) => [{ address: host === 'public-site.com' ? '93.184.216.34' : '10.0.0.5', family: 4 }] };

describe('service workers', () => {
  it('a hosted context and page are created with serviceWorkers:block, caller options kept', async () => {
    const seen = [];
    const ctx = { route: async () => {}, routeWebSocket: async () => {}, addInitScript: async () => {} };
    const browser = {
      newContext: async (o) => { seen.push(o); return ctx; },
      newPage: async (o) => { seen.push(o); return { context: () => ctx }; },
    };
    const hosted = guardBrowser(browser, true);
    await hosted.newContext({ userAgent: 'ua', serviceWorkers: 'allow' });
    await hosted.newContext();
    await hosted.newPage({ viewport: { width: 1, height: 1 } });
    assert.deepEqual(seen[0], { userAgent: 'ua', serviceWorkers: 'block' });
    assert.deepEqual(seen[1], { serviceWorkers: 'block' });
    assert.deepEqual(seen[2], { viewport: { width: 1, height: 1 }, serviceWorkers: 'block' });
    assert.deepEqual(withBlockedServiceWorkers([]), [{ serviceWorkers: 'block' }]);
  });

  it('control: a local context gets exactly the options the caller passed', async () => {
    const seen = [];
    const browser = { newContext: async (...a) => { seen.push(a); return {}; } };
    await guardBrowser(browser, false).newContext({ userAgent: 'ua' });
    assert.deepEqual(seen, [[{ userAgent: 'ua' }]]);
  });
});

describe('WebSockets', () => {
  /** A context exposing routeWebSocket so the handler can be driven with synthetic sockets. */
  function wsContext() {
    let handler;
    return {
      route: async () => {},
      routeWebSocket: async (_p, h) => { handler = h; },
      addInitScript: async () => {},
      async open(url) {
        const out = { connected: false, closed: null };
        await handler({ url: () => url, connectToServer: () => { out.connected = true; }, close: (o) => { out.closed = o; } });
        return out;
      },
    };
  }

  it('closes a WebSocket to a private literal, metadata or a private-resolving name', async () => {
    const ctx = wsContext();
    const blocked = [];
    await guardBrowserContext(ctx, { dnsAdapter: DNS, onBlocked: (u, r) => blocked.push([u, r]) });
    for (const url of ['ws://127.0.0.1:9229/', 'wss://169.254.169.254/', 'ws://[::1]/', 'wss://rebinds-site.com/s']) {
      const r = await ctx.open(url);
      assert.equal(r.connected, false, url);
      assert.equal(r.closed.code, 1008, url);
    }
    assert.equal(blocked.length, 4);
  });

  it('control: a WebSocket to a public host is connected through', async () => {
    const ctx = wsContext();
    await guardBrowserContext(ctx, { dnsAdapter: DNS });
    const r = await ctx.open('wss://public-site.com/socket');
    assert.equal(r.connected, true);
    assert.equal(r.closed, null);
  });

  it('a validator that throws closes the socket (fail closed)', async () => {
    const ctx = wsContext();
    await guardBrowserContext(ctx, { validate: async () => { throw new Error('boom'); } });
    assert.equal((await ctx.open('wss://public-site.com/')).connected, false);
  });

  it('without routeWebSocket an init script removes WebSocket; with neither it throws', async () => {
    const scripts = [];
    await guardBrowserContext({ route: async () => {}, addInitScript: async (s) => scripts.push(s) });
    assert.equal(scripts.length, 2);
    assert.match(scripts[0], /WebSocket/);
    assert.match(scripts[1], /RTCPeerConnection/);
    await assert.rejects(guardBrowserContext({ route: async () => {} }), /cannot guard WebSockets/);
  });

  it('the Playwright this repo ships declares routeWebSocket (the fallback is not the live path)', () => {
    const dir = path.join(__dirname, '..', 'website', 'node_modules', 'playwright-core', 'types', 'types.d.ts');
    if (!fs.existsSync(dir)) return; // skip-ok: Playwright is an optional install
    assert.match(fs.readFileSync(dir, 'utf8'), /routeWebSocket\(/);
  });
});

describe('browser helpers guard unless told hosted:false', () => {
  function fakeBrowser(routes) {
    const page = { route: async () => {}, goto: async () => {}, addStyleTag: async () => {}, screenshot: async () => Buffer.from('x'), close: async () => {} };
    const ctx = { route: async () => routes.push(1), routeWebSocket: async () => {}, addInitScript: async () => {}, newPage: async () => page, close: async () => {} };
    return { newContext: async () => ctx, close: async () => {} };
  }

  it('stabilisedContext: default and hosted:true are guarded, hosted:false is not', async () => {
    for (const [opts, expected] of [[{}, 1], [{ hosted: true }, 1], [{ hosted: false }, 0]]) {
      const routes = [];
      await stabilisedContext(fakeBrowser(routes), opts);
      assert.equal(routes.length, expected, JSON.stringify(opts));
    }
  });

  it('captureUrlScreenshot: default is guarded, hosted:false is not', async () => {
    for (const [extra, expected] of [[{}, 1], [{ hosted: false }, 0]]) {
      const routes = [];
      const playwright = { chromium: { launch: async () => fakeBrowser(routes) } };
      await captureUrlScreenshot({ url: 'https://public-site.com/', playwright, ...extra }).catch(() => {}); // error-ok: only the guard registration is measured
      assert.equal(routes.length, expected, JSON.stringify(extra));
    }
  });

  it('the local MCP passes hosted:false explicitly to captureUrlScreenshot', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'bin', 'gatetest-mcp.mjs'), 'utf8');
    const call = src.slice(src.indexOf('captureUrlScreenshot({'));
    assert.match(call.slice(0, call.indexOf('});')), /hosted:\s*false/);
  });
});
