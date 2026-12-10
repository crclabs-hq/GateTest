'use strict';

/**
 * GT-F.103: the residual SSRF paths. A browser follows redirects inside Chromium, so
 * guardBrowserContext checks every request it makes; interactive-elements' link checks
 * take the hosted guard; estate has no private-address classifier of its own.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { guardBrowserContext, isPrivateOrReservedIp, NODE_EGRESS_GUARD } = require('../src/core/ssrf-guard');
const InteractiveElements = require('../src/modules/interactive-elements');
const estateHelpers = require('../src/modules/estate-helpers');

const DNS = { lookup: async (host) => [{ address: host === 'public-site.com' ? '93.184.216.34' : '10.0.0.5', family: 4 }] };

/** A context whose route handlers can be driven with synthetic requests (redirect hops are requests). */
function fakeContext() {
  const handlers = [];
  return {
    route: async (_pattern, h) => { handlers.push(h); },
    routeWebSocket: async () => {},
    addInitScript: async () => {},
    async request(url) {
      const out = { url, action: null };
      const route = {
        request: () => ({ url: () => url }),
        fallback: () => { out.action = 'fallback'; },
        abort: (code) => { out.action = `abort:${code}`; },
      };
      await handlers[handlers.length - 1](route);
      return out;
    },
  };
}

describe('guardBrowserContext', () => {
  it('refuses a redirect hop to a private literal, a private-resolving name and metadata', async () => {
    const ctx = fakeContext();
    const blocked = [];
    await guardBrowserContext(ctx, { dnsAdapter: DNS, onBlocked: (u, r) => blocked.push([u, r]) });
    assert.equal((await ctx.request('http://169.254.169.254/latest/meta-data/')).action, 'abort:blockedbyclient');
    assert.equal((await ctx.request('http://127.0.0.1:3000/')).action, 'abort:blockedbyclient');
    assert.equal((await ctx.request('http://[::1]/')).action, 'abort:blockedbyclient');
    assert.equal((await ctx.request('https://rebinds-site.com/x')).action, 'abort:blockedbyclient');
    assert.equal(blocked.length, 4);
    assert.equal(blocked[3][1], 'resolves-to-private-address');
  });

  it('control: a public target is passed on, and so are non-network schemes', async () => {
    const ctx = fakeContext();
    await guardBrowserContext(ctx, { dnsAdapter: DNS });
    assert.equal((await ctx.request('https://public-site.com/page')).action, 'fallback');
    assert.equal((await ctx.request('data:text/html,hi')).action, 'fallback');
    assert.equal((await ctx.request('about:blank')).action, 'fallback');
  });

  it('a validator that throws refuses the request (fail closed)', async () => {
    const ctx = fakeContext();
    await guardBrowserContext(ctx, { validate: async () => { throw new Error('boom'); } });
    assert.equal((await ctx.request('https://public-site.com/')).action, 'abort:blockedbyclient');
  });
});

describe('interactive-elements: wiring', () => {
  it('a hosted run guards its link checks and its browser context; a local run does not', async () => {
    const hostedModule = new InteractiveElements();
    hostedModule.hosted = true;
    const localModule = new InteractiveElements();
    localModule.hosted = false;
    assert.equal(hostedModule._isHosted({}), true);
    assert.equal(localModule._isHosted({}), false);

    const routes = [];
    const browser = { newContext: async () => ({ route: async (...a) => routes.push(a), routeWebSocket: async () => {}, addInitScript: async () => {}, newPage: async () => { throw new Error('stop'); }, close: async () => {} }) };
    hostedModule._guard = NODE_EGRESS_GUARD;
    await assert.rejects(hostedModule._crawl(browser, 'https://public-site.com/', {}), /stop/);
    assert.equal(routes.length, 1, 'hosted: the context carries the redirect guard');
    routes.length = 0;
    localModule._guard = null;
    await assert.rejects(localModule._crawl(browser, 'http://localhost:3000/', {}), /stop/);
    assert.equal(routes.length, 0, 'control: a local run is unguarded');
  });

  it('_checkLinkLive refuses a loopback target when guarded and reaches it when not', async () => {
    let hits = 0;
    const server = http.createServer((req, res) => { hits += 1; res.writeHead(200); res.end('ok'); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}/`;
    try {
      const guarded = new InteractiveElements();
      guarded._guard = NODE_EGRESS_GUARD;
      await assert.rejects(guarded._checkLinkLive(url, 2000));
      assert.equal(hits, 0, 'guarded: the server was never reached');
      const open = new InteractiveElements();
      open._guard = null;
      assert.equal(await open._checkLinkLive(url, 2000), 200);
      assert.ok(hits > 0);
    } finally {
      server.close();
    }
  });
});

describe('estate: one private-address rule', () => {
  it('keeps no second classifier', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'modules', 'estate-helpers.js'), 'utf8');
    assert.equal(/NON_PUBLIC\b/.test(src), false);
    assert.equal(estateHelpers.NON_PUBLIC, undefined);
    assert.match(src, /isPrivateOrReservedIp/);
  });

  it('agrees with the guard on a private and a public address', () => {
    for (const [ip, fam] of [['169.254.169.254', 4], ['10.1.2.3', 4], ['::1', 6], ['fd00::1', 6], ['149.28.119.158', 4], ['2606:4700::1111', 6]]) {
      assert.equal(estateHelpers.isNonPublicAddress(ip, fam), isPrivateOrReservedIp(ip), ip);
    }
    assert.equal(estateHelpers.isNonPublicAddress('10.1.2.3', 4), true);
    assert.equal(estateHelpers.isNonPublicAddress('149.28.119.158', 4), false);
  });
});

describe('every browser-creating file goes through guardBrowser', () => {
  const { guardBrowser } = require('../src/core/ssrf-guard');
  const root = path.join(__dirname, '..');

  /** Files the registry loads, plus src/core: the places a Playwright context can be created. */
  function browserFiles() {
    const registry = fs.readFileSync(path.join(root, 'src', 'core', 'registry.js'), 'utf8');
    const files = new Set([...registry.matchAll(/'\.\.\/modules\/([\w-]+\.js)'/g)].map((m) => path.join('src', 'modules', m[1])));
    files.add(path.join('src', 'modules', 'live-crawler-browser-engine.js'));
    for (const f of fs.readdirSync(path.join(root, 'src', 'core'))) if (f.endsWith('.js')) files.add(path.join('src', 'core', f));
    return [...files].filter((f) => /\.(?:launch|newContext|newPage)\(/.test(fs.readFileSync(path.join(root, f), 'utf8')));
  }

  it('finds the known browser files (positive control for the scan)', () => {
    const found = browserFiles().map((f) => path.basename(f));
    for (const n of ['chaos.js', 'interactive-elements.js', 'live-crawler-browser-engine.js', 'screenshot-capture.js', 'accessibility.js', 'playwright-stability.js']) {
      assert.ok(found.includes(n), n);
    }
    assert.ok(found.length >= 15, `found ${found.length}`);
  });

  it('each one calls guardBrowser or guardBrowserContext', () => {
    const missing = browserFiles().filter((f) => {
      const src = fs.readFileSync(path.join(root, f), 'utf8');
      return f !== path.join('src', 'core', 'ssrf-guard.js') && f !== path.join('src', 'core', 'browser-launcher.js') && !/guardBrowser(?:Context)?\(/.test(src);
    });
    assert.deepEqual(missing, []);
  });

  it('hosted: contexts and pages get the route guard; local: the browser is returned untouched', async () => {
    const mk = () => {
      const routes = [];
      const ctx = { route: async () => routes.push(1), routeWebSocket: async () => {}, addInitScript: async () => {} };
      return { routes, browser: { newContext: async () => ctx, newPage: async () => ({ context: () => ctx }) } };
    };
    const h = mk();
    const hosted = guardBrowser(h.browser, true);
    await hosted.newContext();
    await hosted.newPage();
    assert.equal(h.routes.length, 2);
    assert.equal(guardBrowser(hosted, true), hosted, 'idempotent');
    const l = mk();
    const local = guardBrowser(l.browser, false);
    assert.equal(local, l.browser);
    await local.newContext();
    await local.newPage();
    assert.equal(l.routes.length, 0, 'control: a local run is unguarded');
  });
});

describe('192.0.0.0/24 (RFC 6890 IETF protocol assignments) is refused', () => {
  it('refuses 192.0.0.x, still allows a neighbouring public address', () => {
    assert.equal(isPrivateOrReservedIp('192.0.0.8'), true);
    assert.equal(estateHelpers.isNonPublicAddress('192.0.0.1', 4), true);
    assert.equal(isPrivateOrReservedIp('192.1.0.1'), false);
  });
});
