'use strict';

// /api/recipes no longer creates fix_recipes (ADR-003 stage 3): it asks the ledger and answers
// 503 not-checked when the schema is behind, never a 200 with empty data.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadControl } = require('./control-harness');
const ledger = require('./helpers/schema-ledger');

const ROUTE = path.join(__dirname, '..', 'website', 'app', 'api', 'recipes', 'route.ts');

function load(rows = []) {
  const calls = [];
  const sql = async (strings, ...values) => { calls.push(strings.join('?')); return rows; };
  const route = loadControl('app/api/recipes/route.ts', {
    'lib/db.ts': { getDb: () => sql },
    'lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
    'lib/fix-recipe-store': { recordRecipe: async () => { await require('../website/app/lib/migrate/require-schema').assertSchema(1); } },
  });
  return { route, calls };
}
const req = { url: 'http://x/api/recipes', headers: new Map(), json: async () => ({}) };

describe('/api/recipes schema gate', () => {
  beforeEach(() => ledger.at(1));
  afterEach(() => ledger.reset());

  it('the source holds no DDL', () => {
    assert.doesNotMatch(fs.readFileSync(ROUTE, 'utf8'), /CREATE\s+TABLE/i);
  });

  it('schema current: GET runs only the SELECT and returns the rows', async () => {
    const { route, calls } = load([{ module: 'm', confidence: 0.9 }]);
    const r = await route.GET(req);
    assert.equal(r.status, 200);
    assert.equal(r.body.recipes.length, 1);
    assert.equal(calls.length, 1);
    assert.match(calls[0], /SELECT module/);
  });

  it('control: schema at 0 is 503 not_checked with no query and no recipes claimed', async () => {
    ledger.at(0);
    const { route, calls } = load([{ module: 'm' }]);
    const r = await route.GET(req);
    assert.equal(r.status, 503);
    assert.equal(r.body.state, 'not_checked');
    assert.deepEqual(r.body.recipes, []);
    assert.equal(calls.length, 0);
  });

  it('control: an unreadable ledger is also 503', async () => {
    ledger.unreadable();
    const { route, calls } = load([]);
    assert.equal((await route.GET(req)).status, 503);
    assert.equal(calls.length, 0);
  });
});
