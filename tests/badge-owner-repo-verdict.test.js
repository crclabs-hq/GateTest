'use strict';
// GT-C.35: /badge/:owner/:repo reads its verdict through loadBadgeVerdict (lib/badge-verdict.js).
const { describe, it, beforeEach, afterEach } = require('node:test');
const ledger = require('./helpers/schema-ledger');

beforeEach(() => ledger.at(9));
afterEach(() => ledger.reset());
const assert = require('node:assert');
const { loadTsRoute } = require('./helpers/load-ts-route');

class FakeResponse { constructor(body, init) { this.body = body; this.init = init; } }
const nextServer = { NextResponse: FakeResponse, NextRequest: class {} };
const DAY = 86400000;
const mod = (o) => ({ name: 'm', status: 'passed', checks: 3, issues: 0, duration: 1, ...o });

// Both queries (visibility gate on scan_history, then `scans`) get the same rows; visibility null = unknown.
function dbWith(visibility, scans) {
  return { getDb: () => async () => scans.map((r) => ({ ...(visibility ? { visibility } : {}), ...r })) };
}
async function svgOf(visibility, scans) {
  const route = loadTsRoute('app/badge/[owner]/[repo]/route.ts', {
    'next/server': nextServer,
    '@/app/lib/db': dbWith(visibility, scans),
    '@/app/lib/badge-svg': loadTsRoute('app/lib/badge-svg.ts'),
  });
  return (await route.GET({}, { params: Promise.resolve({ owner: 'o', repo: 'r.svg' }) })).body;
}
const scan = (o) => [{ repo_url: 'https://github.com/o/r', score: 90, results: [mod({})], completed_at: new Date().toISOString(), ...o }];

describe('GT-C.35 /badge/:owner/:repo verdict', () => {
  it('a scan 31 days old renders NOT CHECKED, no letter', async () => {
    const svg = await svgOf('public', scan({ completed_at: new Date(Date.now() - 31 * DAY).toISOString() }));
    assert.match(svg, /NOT CHECKED/);
    assert.doesNotMatch(svg, /passed|scored/);
  });
  it('a fresh blocked scan renders blocked', async () => {
    const svg = await svgOf('public', scan({ score: 60, results: [mod({ status: 'failed', issues: 3 })] }));
    assert.match(svg, />blocked</);
    assert.doesNotMatch(svg, />passed</);
  });
  it('advisory never reads passed', async () => {
    const svg = await svgOf('public', scan({ results: [mod({ issues: 2 })] }));
    assert.match(svg, />advisory</);
    assert.doesNotMatch(svg, />passed</);
  });
  it('control: a fresh clean scan reads passed', async () => {
    assert.match(await svgOf('public', scan({ score: 100 })), />passed</);
  });
  it('private and unknown visibility expose no verdict, identical to unscanned', async () => {
    const priv = await svgOf('private', scan({}));
    assert.strictEqual(priv, await svgOf(null, scan({})));
    assert.strictEqual(priv, await svgOf('public', []));
    assert.strictEqual(priv, await svgOf('private', []));
    assert.doesNotMatch(priv, /passed|blocked|advisory|scored/);
  });
  it('the route imports the verdict loader, not a private row query', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '../website/app/badge/[owner]/[repo]/route.ts'), 'utf8');
    assert.match(src, /loadBadgeVerdictAndRow/);
    assert.doesNotMatch(src, /loadPublicScanRow/);
  });
});
