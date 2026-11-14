'use strict';
// The MCP key is validated with POST + JSON body, never in a URL. The old GET
// ?key= form stays (npm-published clients use it) but is marked deprecated.
// No network: the route runs against injected store/db, the client against an
// injected fetch.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('node:vm');
const { loadTsRoute, ROOT } = require('./helpers/load-ts-route');

const GOOD = 'gtmcp_' + 'a'.repeat(64);
const INACTIVE = 'gtmcp_' + 'b'.repeat(64);

function route({ dbThrows = false } = {}) {
  const lookups = [];
  return {
    lookups,
    mod: loadTsRoute('app/api/mcp/validate/route.ts', {
      'next/server': { NextResponse: { json: (body, init = {}) => ({ body, status: init.status || 200, headers: init.headers || {} }) } },
      '@/app/lib/db': { getDb: () => ({}) },
      '@/app/lib/mcp-subscription-store': {
        findByApiKey: async (_db, key) => {
          lookups.push(key);
          if (dbThrows) throw new Error(`connection refused while looking up ${key}`);
          return key === GOOD ? { status: 'active' } : key === INACTIVE ? { status: 'canceled' } : null;
        },
      },
    }),
  };
}
const postReq = (body, headers = {}) => ({
  url: 'http://x/api/mcp/validate', headers: { get: (k) => headers[k.toLowerCase()] ?? null }, text: async () => body,
});
const getReq = (key) => ({ url: `http://x/api/mcp/validate${key === undefined ? '' : `?key=${key}`}`, headers: { get: () => null } });

test('POST: an active key is valid; unknown and inactive keys are not', async () => {
  const { mod } = route();
  assert.deepEqual((await mod.POST(postReq(JSON.stringify({ key: GOOD })))).body, { valid: true });
  assert.deepEqual((await mod.POST(postReq(JSON.stringify({ key: 'gtmcp_' + 'c'.repeat(64) })))).body, { valid: false });
  assert.deepEqual((await mod.POST(postReq(JSON.stringify({ key: INACTIVE })))).body, { valid: false });
});

test('POST: bad JSON, missing key, non-string key, wrong prefix, short key -> valid:false, status 200, no DB lookup', async () => {
  const { mod, lookups } = route();
  const bodies = ['{not json', '', '{}', 'null', JSON.stringify({ key: 42 }), JSON.stringify({ key: 'sk_' + 'a'.repeat(67) }), JSON.stringify({ key: 'gtmcp_short' }), JSON.stringify([GOOD])];
  for (const b of bodies) {
    const r = await mod.POST(postReq(b));
    assert.equal(r.status, 200, b);
    assert.deepEqual(r.body, { valid: false }, b);
  }
  assert.deepEqual(lookups, [], 'nothing malformed reaches the database');
});

test('POST: an oversized body is refused as valid:false without being read', async () => {
  const { mod, lookups } = route();
  let read = false;
  const req = { url: 'http://x', headers: { get: (k) => (k.toLowerCase() === 'content-length' ? '100000' : null) }, text: async () => { read = true; return JSON.stringify({ key: GOOD }); } };
  assert.deepEqual((await mod.POST(req)).body, { valid: false });
  assert.equal(read, false);
  assert.deepEqual(lookups, []);
});

test('control: GET still answers as before and carries Deprecation: true', async () => {
  const { mod } = route();
  const ok = await mod.GET(getReq(GOOD));
  assert.deepEqual(ok.body, { valid: true });
  assert.equal(ok.headers.Deprecation, 'true');
  const bad = await mod.GET(getReq('nope'));
  assert.deepEqual(bad.body, { valid: false });
  assert.equal(bad.headers.Deprecation, 'true');
  assert.deepEqual((await mod.GET(getReq(undefined))).body, { valid: false });
});

test('POST carries no Deprecation header (control for the GET header)', async () => {
  const { mod } = route();
  assert.equal((await mod.POST(postReq(JSON.stringify({ key: GOOD })))).headers.Deprecation, undefined);
});

test('a DB failure answers valid:false and neither logs nor echoes the key', async () => {
  const { mod } = route({ dbThrows: true });
  const logged = [];
  const orig = console.error;
  console.error = (...a) => logged.push(a.join(' '));
  try {
    const p = await mod.POST(postReq(JSON.stringify({ key: GOOD })));
    const g = await mod.GET(getReq(GOOD));
    assert.deepEqual(p.body, { valid: false });
    assert.deepEqual(g.body, { valid: false });
    assert.ok(logged.length >= 2, 'the failure is still logged (control)');
    for (const line of logged) assert.ok(!line.includes(GOOD), 'key must not appear in logs');
    assert.ok(!JSON.stringify([p, g]).includes(GOOD), 'key must not appear in responses');
  } finally { console.error = orig; }
});

// -- the client (bin/gatetest-mcp.mjs) -------------------------------------
function loadClient(fetchImpl) {
  const src = fs.readFileSync(path.join(ROOT, 'bin/gatetest-mcp.mjs'), 'utf8');
  const start = src.indexOf('async function isKeyValid()');
  const end = src.indexOf('function gateDenied(');
  assert.ok(start > 0 && end > start, 'isKeyValid must be present');
  const ctx = {
    process: { env: { GATETEST_API_KEY: GOOD } }, Date, AbortSignal, JSON, fetch: fetchImpl,
    _keyCache: { valid: null, ts: 0 }, KEY_TTL_MS: 3_600_000, GATETEST_MCP_BASE: 'https://api.example',
  };
  vm.createContext(ctx);
  vm.runInContext(`${src.slice(start, end)}\nthis.isKeyValid = isKeyValid;`, ctx);
  return ctx;
}

test('client: validates with POST, key only in the JSON body, never in the URL', async () => {
  let seen;
  const ctx = loadClient(async (url, init) => { seen = { url, init }; return { json: async () => ({ valid: true }) }; });
  assert.equal(await ctx.isKeyValid(), true);
  assert.equal(seen.url, 'https://api.example/api/mcp/validate');
  assert.ok(!seen.url.includes(GOOD) && !seen.url.includes('key='), 'no key in URL');
  assert.equal(seen.init.method, 'POST');
  assert.equal(seen.init.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(seen.init.body), { key: GOOD });
});

test('client: network failure falls back to the stale cache; no cache means false', async () => {
  const ctx = loadClient(async () => { throw new Error('offline'); });
  assert.equal(await ctx.isKeyValid(), false);
  ctx._keyCache.valid = true; ctx._keyCache.ts = 0; // stale
  assert.equal(await ctx.isKeyValid(), true);
});

test('client: a short or wrong-prefix key never reaches the network (control)', async () => {
  let calls = 0;
  const ctx = loadClient(async () => { calls++; return { json: async () => ({ valid: true }) }; });
  ctx.process.env.GATETEST_API_KEY = 'gtmcp_short';
  assert.equal(await ctx.isKeyValid(), false);
  assert.equal(calls, 0);
});
