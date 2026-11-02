'use strict';

/**
 * Server-side self-calls: WHERE they go and WHAT they carry.
 *  - With no base URL configured outside production, a self-call is "not configured", never a
 *    silent call to the production origin (the site-url default).
 *  - Only allow-listed headers are forwarded (MCP keys included); the target is always our own configured origin.
 *  - /api/badge redirects to siteUrl(), never to the request's Host-derived origin.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const { selfCallOrigin, forwardHeaders } = require('../website/app/lib/self-call');
const { loadTsRoute } = require('./helpers/load-ts-route');

describe('selfCallOrigin', () => {
  it('unconfigured outside production is not-configured (never the production default)', () => {
    assert.deepEqual(selfCallOrigin({}), { ok: false, reason: 'not-configured' });
    assert.deepEqual(selfCallOrigin({ NODE_ENV: 'development' }), { ok: false, reason: 'not-configured' });
    assert.deepEqual(selfCallOrigin({ NEXT_PUBLIC_BASE_URL: '   ' }), { ok: false, reason: 'not-configured' });
  });
  it('control: configured, or production, resolves the platform origin', () => {
    assert.equal(selfCallOrigin({ NEXT_PUBLIC_BASE_URL: 'https://x.test' }).ok, true);
    assert.equal(selfCallOrigin({ GATETEST_PUBLIC_BASE_URL: 'https://x.test' }).ok, true);
    assert.equal(selfCallOrigin({ NODE_ENV: 'production' }).ok, true);
  });
});

describe('forwardHeaders', () => {
  const incoming = new Headers({
    cookie: 'gt_session=abc; gt_admin=def', authorization: 'Bearer secret', host: 'evil.test', 'x-forwarded-host': 'evil.test',
    'content-length': '999', 'x-admin-token': 'tok', origin: 'https://site.test', 'x-forwarded-for': '203.0.113.9',
    'user-agent': 'ua', 'x-gatetest-caller': 'watch-auto-fix', connection: 'keep-alive', 'x-gatetest-key': 'gtmcp_k',
  });
  it('drops a non-gtmcp Authorization, Host, hop-by-hop headers and internal markers', () => {
    const out = forwardHeaders(incoming);
    for (const k of ['authorization', 'host', 'x-forwarded-host', 'content-length', 'x-gatetest-caller', 'connection']) assert.equal(out[k], undefined, k);
    assert.equal(out['x-admin-token'], 'tok', 'control: the allow-listed identity header is still forwarded');
    assert.equal(out['x-forwarded-for'], '203.0.113.9');
  });
  it('control: cookies, the MCP key header and a gtmcp_ bearer are forwarded', () => {
    const out = forwardHeaders(new Headers({ cookie: 'gt_session=abc', 'x-gatetest-key': 'gtmcp_k', authorization: 'Bearer gtmcp_abc' }));
    assert.equal(out.cookie, 'gt_session=abc');
    assert.equal(out['x-gatetest-key'], 'gtmcp_k');
    assert.equal(out.authorization, 'Bearer gtmcp_abc');
  });
  it('the credential headers come from the one list extractKey reads', () => {
    const { KEY_HEADERS } = require('../website/app/lib/mcp-remote-core.cjs');
    assert.deepEqual([...KEY_HEADERS], ['authorization', 'x-gatetest-key']);
  });
});

describe('/api/scan/fix/stream self-call', () => {
  let realFetch; let calls; let env;
  beforeEach(() => {
    realFetch = global.fetch; calls = [];
    env = { b: process.env.NEXT_PUBLIC_BASE_URL, g: process.env.GATETEST_PUBLIC_BASE_URL, n: process.env.NODE_ENV };
    global.fetch = async (url, init) => { calls.push({ url: String(url), init }); return new Response('{}', { status: 200 }); };
  });
  afterEach(() => {
    global.fetch = realFetch;
    for (const [k, v] of [['NEXT_PUBLIC_BASE_URL', env.b], ['GATETEST_PUBLIC_BASE_URL', env.g], ['NODE_ENV', env.n]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
  const load = () => loadTsRoute('app/api/scan/fix/stream/route.ts', {
    'next/server': {},
    '@/app/lib/admin-auth-origin': { isAdminRequestSameOriginAsync: async () => true },
    '@/app/lib/progress-emitter': { createEmitter: () => ({ emit() {}, end: async () => {}, response: new Response('stream') }) },
  });
  const req = (url) => ({ headers: new Headers({ cookie: 'gt_session=abc', authorization: 'Bearer s', 'x-admin-token': 't' }), url, text: async () => '{"a":1}' });

  it('not configured outside production: 503 not-configured and NO request is made', async () => {
    delete process.env.NEXT_PUBLIC_BASE_URL; delete process.env.GATETEST_PUBLIC_BASE_URL; process.env.NODE_ENV = 'development';
    const res = await load().POST(req('http://localhost:3000/api/scan/fix/stream'));
    assert.equal(res.status, 503);
    assert.match(await res.text(), /not-configured/);
    assert.equal(calls.length, 0);
  });
  const forwarded = async (headers, url) => {
    process.env.NEXT_PUBLIC_BASE_URL = 'https://site.test';
    await load().POST({ headers: new Headers(headers), url, text: async () => '{"a":1}' });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(calls[0].url, 'https://site.test/api/scan/fix');
    return calls[0].init.headers;
  };
  it('an MCP gtmcp_ bearer still reaches the entitlement check', async () => {
    const { extractKey } = require('../website/app/lib/mcp-remote-core.cjs');
    const h = await forwarded({ authorization: 'Bearer gtmcp_' + 'a'.repeat(64) }, 'https://site.test/api/scan/fix/stream');
    assert.equal(extractKey(h), 'gtmcp_' + 'a'.repeat(64));
  });
  it('x-gatetest-key still reaches the entitlement check', async () => {
    const { extractKey } = require('../website/app/lib/mcp-remote-core.cjs');
    const h = await forwarded({ 'x-gatetest-key': 'gtmcp_' + 'b'.repeat(64) }, 'https://site.test/api/scan/fix/stream');
    assert.equal(extractKey(h), 'gtmcp_' + 'b'.repeat(64));
  });
  it('a signed-in customer cookie is forwarded when the proxy shows req.url as http://10.0.1.1:3000', async () => {
    const h = await forwarded({ cookie: 'gt_customer=signed' }, 'http://10.0.1.1:3000/api/scan/fix/stream');
    assert.equal(h.cookie, 'gt_customer=signed');
  });
  it('a non-gtmcp Authorization header is not forwarded', async () => {
    const h = await forwarded({ authorization: 'Bearer ghp_githubtoken', cookie: 'c=1' }, 'https://site.test/api/scan/fix/stream');
    assert.equal(h.authorization, undefined);
    assert.equal(h.cookie, 'c=1', 'control: the same request still carries its cookie');
  });
});

describe('/api/badge ?repo= redirect', () => {
  it('redirects to siteUrl(), not to the Host-derived origin', async () => {
    const { siteUrl } = require('../website/app/lib/site-url');
    const redirects = [];
    const route = loadTsRoute('app/api/badge/route.ts', {
      '../../lib/badge-svg': { escapeXml: (x) => x },
      'next/server': { NextResponse: { redirect: (u, init) => { redirects.push(String(u)); return { status: init.status, headers: new Headers(init.headers) }; } } },
    });
    const sp = new URLSearchParams('repo=octo/hello');
    const res = await route.GET({ nextUrl: { searchParams: sp, origin: 'http://evil.test' }, url: 'http://evil.test/api/badge?repo=octo/hello' });
    assert.equal(res.status, 307);
    assert.deepEqual(redirects, [siteUrl('/badge/octo/hello.svg')]);
    assert.doesNotMatch(redirects[0], /evil/);
  });
});
