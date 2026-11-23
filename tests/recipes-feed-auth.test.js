'use strict';

// /api/recipes is NOT a public feed (CLAUDE.md zero-trust: private repo data never public).
// fix_recipes rows are source snippets with no tenant column, so GET needs the same
// bearer token as PUT; 503 when none is configured, 401 when absent or wrong.
// Tenant scoping of the table itself is deferred to the flywheel ADR.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { loadControl } = require('./control-harness');
const ledger = require('./helpers/schema-ledger');
const remote = require('../src/core/recipe-store-remote');

const TOKEN = 'unit-test-recipe-token-0123456789';
const ROW = { module: 'ssrf', finding_type: 'x', file_extension: '.ts', before_snippet: 'SECRET-SRC-A', after_snippet: 'SECRET-SRC-B', confidence: 0.9, usage_count: 3 };

function load() {
  const recorded = [];
  const sql = async () => [ROW];
  const route = loadControl('app/api/recipes/route.ts', {
    'lib/db.ts': { getDb: () => sql },
    'lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
    'lib/fix-recipe-store.js': { recordRecipe: async (o) => { recorded.push(o); } },
  });
  return { route, recorded };
}
const mkReq = (headers = {}, body = {}) => ({
  url: 'http://x/api/recipes',
  headers: { get: (k) => headers[k.toLowerCase()] ?? null },
  json: async () => body,
});
const bearer = (t) => ({ authorization: `Bearer ${t}` });

describe('GET /api/recipes is token-gated', () => {
  let saved;
  beforeEach(() => { ledger.at(1); saved = process.env.GATETEST_RECIPE_STORE_TOKEN; process.env.GATETEST_RECIPE_STORE_TOKEN = TOKEN; });
  afterEach(() => {
    ledger.reset();
    if (saved === undefined) delete process.env.GATETEST_RECIPE_STORE_TOKEN; else process.env.GATETEST_RECIPE_STORE_TOKEN = saved;
  });

  it('no token configured: 503 not-available, no rows', async () => {
    delete process.env.GATETEST_RECIPE_STORE_TOKEN;
    const r = await load().route.GET(mkReq(bearer(TOKEN)));
    assert.equal(r.status, 503);
    assert.equal(r.body.reason, 'not-available');
    assert.equal(JSON.stringify(r.body).includes('SECRET-SRC'), false);
  });

  it('no Authorization header: 401 and no row, no before/after keys', async () => {
    const r = await load().route.GET(mkReq());
    assert.equal(r.status, 401);
    assert.equal(r.headers['cache-control'], 'no-store');
    const body = JSON.stringify(r.body);
    assert.equal(body.includes('before'), false);
    assert.equal(body.includes('after'), false);
    assert.equal(body.includes('SECRET-SRC'), false);
  });

  it('wrong token (same and different length): 401', async () => {
    const { route } = load();
    assert.equal((await route.GET(mkReq(bearer('x'.repeat(TOKEN.length))))).status, 401);
    assert.equal((await route.GET(mkReq(bearer('short')))).status, 401);
    assert.equal((await route.GET(mkReq({ authorization: TOKEN }))).status, 401);
  });

  it('right token: 200 with the stubbed rows, no-store and Vary: Authorization', async () => {
    const r = await load().route.GET(mkReq(bearer(TOKEN)));
    assert.equal(r.status, 200);
    assert.equal(r.body.recipes.length, 1);
    assert.equal(r.body.recipes[0].before_snippet, 'SECRET-SRC-A');
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(r.headers.vary, 'Authorization');
  });
});

describe('PUT /api/recipes input caps', () => {
  let saved;
  beforeEach(() => { ledger.at(1); saved = process.env.GATETEST_RECIPE_STORE_TOKEN; process.env.GATETEST_RECIPE_STORE_TOKEN = TOKEN; });
  afterEach(() => {
    ledger.reset();
    if (saved === undefined) delete process.env.GATETEST_RECIPE_STORE_TOKEN; else process.env.GATETEST_RECIPE_STORE_TOKEN = saved;
  });
  const good = { module: 'm', findingType: 'f', filePath: 'a.ts', beforeContent: 'a', afterContent: 'b' };

  it('control: a well-formed PUT is recorded', async () => {
    const { route, recorded } = load();
    const r = await route.PUT(mkReq(bearer(TOKEN), good));
    assert.equal(r.status, 200);
    assert.equal(recorded.length, 1);
  });

  it('oversize content is 400 and never reaches the store', async () => {
    const { route, recorded } = load();
    const r = await route.PUT(mkReq(bearer(TOKEN), { ...good, afterContent: 'x'.repeat(200_001) }));
    assert.equal(r.status, 400);
    assert.equal(recorded.length, 0);
  });

  it('a NUL byte is 400', async () => {
    const { route, recorded } = load();
    assert.equal((await route.PUT(mkReq(bearer(TOKEN), { ...good, beforeContent: 'a\u0000b' }))).status, 400);
    assert.equal(recorded.length, 0);
  });

  it('PUT without a token is still 401', async () => {
    assert.equal((await load().route.PUT(mkReq({}, good))).status, 401);
  });
});

describe('CLI reader against a token-gated feed', () => {
  function serve(status, seen) {
    const server = http.createServer((req, res) => {
      seen.push(req.headers.authorization || null);
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ reason: 'x' }));
    });
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/api/recipes` })));
  }
  for (const status of [401, 503]) {
    it(`a ${status} answer is "no remote recipes": no throw, no rows`, async () => {
      const seen = [];
      const { server, url } = await serve(status, seen);
      try {
        const res = await remote.loadRemoteRecipes(url, { env: { GATETEST_RECIPE_STORE_TOKEN: TOKEN } });
        assert.equal(res, null);
        assert.deepEqual(seen, [`Bearer ${TOKEN}`]);
      } finally { server.close(); }
    });
  }
  it('control: without a token the reader sends no Authorization header', async () => {
    const seen = [];
    const { server, url } = await serve(401, seen);
    try {
      assert.equal(await remote.loadRemoteRecipes(url, { env: {} }), null);
      assert.deepEqual(seen, [null]);
    } finally { server.close(); }
  });
});
