// =============================================================================
// /api/finding/dismiss — ROUTE SHAPE TEST
// =============================================================================
// Verifies the route file's import shape + handler signature. The actual
// DB-write path is integration-tested at deploy time (requires DATABASE_URL).
// =============================================================================

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROUTE_PATH = path.join(__dirname, '..', 'website', 'app', 'api', 'finding', 'dismiss', 'route.ts');
const STORE_PATH = path.join(__dirname, '..', 'website', 'app', 'lib', 'finding-feedback-store.ts');

describe('finding/dismiss route — file structure', () => {
  it('route file exists', () => {
    assert.ok(fs.existsSync(ROUTE_PATH));
  });

  it('store file exists', () => {
    assert.ok(fs.existsSync(STORE_PATH));
  });

  it('route exports POST handler', () => {
    const src = fs.readFileSync(ROUTE_PATH, 'utf8');
    assert.match(src, /export\s+async\s+function\s+POST/);
  });

  it('route imports recordDismissal from store', () => {
    const src = fs.readFileSync(ROUTE_PATH, 'utf8');
    assert.match(src, /recordDismissal/);
    assert.match(src, /from\s+["']@\/app\/lib\/finding-feedback-store["']/);
  });

  it('route validates required `rule` field', () => {
    const src = fs.readFileSync(ROUTE_PATH, 'utf8');
    assert.match(src, /missing required field: rule/);
  });

  it('route returns 503 when persistence unavailable', () => {
    const src = fs.readFileSync(ROUTE_PATH, 'utf8');
    // Source matches either `? 503 : 400` or `status: 503`.
    assert.match(src, /503/);
    assert.match(src, /persistence unavailable/);
  });

  it('route validates reason against VALID_REASONS', () => {
    const src = fs.readFileSync(ROUTE_PATH, 'utf8');
    assert.match(src, /invalid reason/);
  });

  it('route caps comment at 500 chars', () => {
    const src = fs.readFileSync(ROUTE_PATH, 'utf8');
    assert.match(src, /comment too long/);
    assert.match(src, /500/);
  });
});

describe('finding-feedback-store — shape', () => {
  it('store creates nothing: finding_dismissals comes from the migration runner (ADR-003)', () => {
    const src = fs.readFileSync(STORE_PATH, 'utf8');
    assert.doesNotMatch(src, /CREATE\s+TABLE/i);
    assert.match(src, /requireSchema\(1\)/);
  });

  it('schema behind: recordDismissal and statsByRule report not-checked and issue no query; current: it inserts', async () => {
    const { loadControl } = require('./control-harness');
    const ledger = require('./helpers/schema-ledger');
    const queries = [];
    const sql = Object.assign(async () => [], { query: async (t) => { queries.push(t); return [{ id: 7 }]; } });
    const store = loadControl('app/lib/finding-feedback-store.ts', { 'lib/db.ts': { getDb: () => sql } });
    const prev = process.env.DATABASE_URL;
    process.env.DATABASE_URL = 'postgres://unused';
    const warn = console.warn; console.warn = () => {};
    try {
      ledger.at(1);
      assert.deepEqual(await store.recordDismissal({ rule: 'a:b' }), { ok: true, id: 7 });
      assert.equal(queries.length, 1);
      ledger.at(0);
      const r = await store.recordDismissal({ rule: 'a:b' });
      assert.equal(r.ok, false);
      assert.match(r.reason, /schema not checked: schema at 0, needs 1/);
      assert.deepEqual(await store.statsByRule(), []);
      assert.equal(queries.length, 1, 'no query while the schema is behind');
    } finally {
      console.warn = warn; ledger.reset();
      if (prev === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = prev;
    }
  });

  it('store exports recordDismissal + statsByRule', () => {
    const src = fs.readFileSync(STORE_PATH, 'utf8');
    assert.match(src, /export\s+async\s+function\s+recordDismissal/);
    assert.match(src, /export\s+async\s+function\s+statsByRule/);
    // The IP comes from lib/client-ip.js (2026-10-25): the store's own reader
    // believed the client-written first X-Forwarded-For entry.
    assert.doesNotMatch(src, /function\s+clientIp/);
    assert.match(fs.readFileSync(ROUTE_PATH, 'utf8'), /import\s*\{\s*clientIp\s*\}\s*from\s*["']@lib\/client-ip["']/);
  });

  it('store has documented VALID_REASONS set', () => {
    const src = fs.readFileSync(STORE_PATH, 'utf8');
    assert.match(src, /VALID_REASONS = new Set/);
    for (const r of ['false-positive', 'intended', 'wont-fix', 'test-only', 'deprecated', 'other']) {
      assert.match(src, new RegExp('"' + r + '"'));
    }
  });

  it('store sanitises long strings via clamp()', () => {
    const src = fs.readFileSync(STORE_PATH, 'utf8');
    assert.match(src, /MAX_COMMENT_LEN/);
    assert.match(src, /MAX_RULE_LEN/);
  });
});
