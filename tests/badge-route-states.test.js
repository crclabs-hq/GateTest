'use strict';
// GT-C.26: the public embed badge /badge/:owner/:repo wears the real verdict; stale, cut, unscanned and private
// repositories never wear a letter grade, and private is byte-identical to unscanned (no leak).
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const { loadTsRoute } = require('./helpers/load-ts-route');
const ledger = require('./helpers/schema-ledger');

class FakeResponse { constructor(body, init) { this.body = body; this.init = init; } }
const nextServer = { NextResponse: FakeResponse, NextRequest: class {} };
const DAY = 86400000;
const mod = (o) => ({ name: 'm', status: 'passed', checks: 3, issues: 0, duration: 1, ...o });
const scanRow = (o) => ({ repo_url: 'https://github.com/o/r', score: 100, results: [mod({})], completed_at: new Date().toISOString(), ...o });
const dbWith = ({ visibility, scans }) => ({
  getDb: () => async (strings) => {
    if (/FROM scans/.test(strings.join('?'))) return scans;
    return visibility ? [{ visibility, repo_url: 'https://github.com/o/r' }] : [];
  },
});
async function get(db) {
  const route = loadTsRoute('app/badge/[owner]/[repo]/route.ts', {
    'next/server': nextServer,
    '@/app/lib/db': db,
    '@/app/lib/badge-svg': loadTsRoute('app/lib/badge-svg.ts'),
  });
  return (await route.GET({}, { params: Promise.resolve({ owner: 'o', repo: 'r.svg' }) })).body;
}

describe('/badge/:owner/:repo states', () => {
  beforeEach(() => ledger.at(9));
  afterEach(() => ledger.reset());
  const pub = (o) => dbWith({ visibility: 'public', scans: [scanRow(o)] });

  it('fresh clean public scan wears a grade, not NOT CHECKED', async () => {
    const svg = await get(pub({}));
    assert.match(svg, /^<svg /);
    assert.doesNotMatch(svg, /NOT CHECKED/);
    assert.match(svg, /issues/);
  });
  it('a scan older than the stale window is NOT CHECKED, never a grade', async () => {
    const svg = await get(pub({ completed_at: new Date(Date.now() - 45 * DAY).toISOString() }));
    assert.match(svg, /NOT CHECKED/);
    assert.doesNotMatch(svg, /issues/);
  });
  it('a cut scan (null score) is not graded', async () => {
    const svg = await get(pub({ score: null }));
    assert.doesNotMatch(svg, /\d+ issues?/);
  });
  it('control: a failing public scan still renders its issue count', async () => {
    const svg = await get(pub({ score: 70, results: [mod({ status: 'failed', issues: 3 })] }));
    assert.match(svg, /3 issues/);
  });
  it('private and unscanned public are byte-identical and carry no verdict', async () => {
    const priv = await get(dbWith({ visibility: 'private', scans: [scanRow({})] }));
    const none = await get(dbWith({ visibility: 'public', scans: [] }));
    assert.strictEqual(priv, none);
    assert.doesNotMatch(priv, /NOT CHECKED|issues|passed|blocked/);
  });
});
