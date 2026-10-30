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
    const browser = { newContext: async () => ({ route: async (...a) => routes.push(a), newPage: async () => { throw new Error('stop'); }, close: async () => {} }) };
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
