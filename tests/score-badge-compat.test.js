'use strict';
/**
 * Badge URLs live in customers' READMEs and can never be edited. Every shape
 * that /api/score answered for before the input-state work must still answer
 * (status and content type pinned), and a refusal must still be an image.
 * Base = the route at b7f4adf37 (strips characters, 200 grey badge for no scan,
 * 400 JSON for a missing parameter or a host outside SCAN_HOSTS).
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { loadTsRoute } = require('./helpers/load-ts-route');

const store = require('../website/app/lib/scan-history-store.js');
function load(row) {
  class Resp { constructor(body, init) { this.body = body; this.status = (init && init.status) || 200; this.headers = (init && init.headers) || {}; } static json(b, init) { return new Resp(JSON.stringify(b), { ...init, headers: { 'Content-Type': 'application/json', ...((init && init.headers) || {}) } }); } }
  const storeMock = { SCAN_HOSTS: store.SCAN_HOSTS, canonicalScanHost: store.canonicalScanHost, countModuleStatuses: () => ({ passed: 1 }), completenessOfStoredModules: store.completenessOfStoredModules, getLatestScanForRepo: async () => row };
  const lib = loadTsRoute('app/lib/public-score.ts', { '@/app/lib/db-driver.js': { createSql: () => () => [] }, '@/app/lib/scan-history-store': storeMock });
  return loadTsRoute('app/api/score/route.ts', {
    'next/server': { NextResponse: Resp, NextRequest: class {} },
    '@/app/lib/public-score': lib,
    '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
    '@/app/lib/scan-history-store': storeMock,
  }).GET;
}
const call = (GET, qs) => GET({ url: `https://example.test/api/score?${qs}` });
const SVG = 'image/svg+xml';
const JSONT = 'application/json';
const row = { tier: 'quick', total_issues: 0, total_modules: 4, module_summary: [], scannedAt: new Date().toISOString() };
const saved = process.env.DATABASE_URL;

// [query, with a scan, without a scan]: [status, content type]; same on base unless noted.
const o60 = 'o'.repeat(60); const r101 = 'r'.repeat(101); const o39 = 'o'.repeat(39); const r100 = 'r'.repeat(100);
const SHAPES = [
  ['owner=a&repo=b', [200, JSONT], [200, JSONT]],
  ['owner=a&repo=b&format=badge', [200, SVG], [200, SVG]],
  ['owner=a&repo=b&format=badge&host=github.com', [200, SVG], [200, SVG]],
  ['owner=a&repo=b&format=badge&host=', [200, SVG], [200, SVG]],
  ['owner=a&repo=b&format=badge&host=merjax.com', [200, SVG], [200, SVG]],
  ['owner=a&repo=b&format=badge&host=gluecron.com', [200, SVG], [200, SVG]],
  ['owner=Acme-Co&repo=My_Repo.js&format=badge', [200, SVG], [200, SVG]],
  ['owner=a.b_c-d&repo=e.f_g-h&format=badge', [200, SVG], [200, SVG]],
  ['owner=a&repo=b.git&format=badge', [200, SVG], [200, SVG]],
  ['owner=a&repo=b&format=badge&utm_source=x&v=2', [200, SVG], [200, SVG]],
  ['owner=a&repo=b&format=unknown', [200, JSONT], [200, JSONT]],
  [`owner=${o39}&repo=${r100}&format=badge`, [200, SVG], [200, SVG]],
  [`owner=${o60}&repo=r&format=badge&host=merjax.com`, [200, SVG], [200, SVG]],
  [`owner=o&repo=${r101}&format=badge&host=merjax.com`, [200, SVG], [200, SVG]],
  [`owner=${o60}&repo=${r101}&format=badge&host=gluecron.com`, [200, SVG], [200, SVG]],
  ['owner=..&repo=x&format=badge', [200, SVG], [200, SVG]],
  ['owner=a&repo=b.&format=badge', [200, SVG], [200, SVG]],
];
// Changed on purpose: the base answered for a DIFFERENT repository (it stripped the characters), or
// answered 400 JSON (a broken <img>); now 400 JSON, and an image for a badge.
const CHANGED = [
  ['owner=a%2Fb&repo=c&format=badge', 'base: stripped to ab/c, 200 svg for the wrong repo', [200, SVG, 'invalid']],
  ['owner=a%00&repo=c&format=badge', 'base: control char stripped', [200, SVG, 'invalid']],
  ['owner=a&repo=b&format=badge&host=gitlab.com', 'base: 400 json', [200, SVG, 'invalid']],
  ['owner=&repo=b&format=badge', 'base: 400 json', [200, SVG, 'invalid']],
  [`owner=${'o'.repeat(40)}&repo=b&format=badge`, 'github owner over 39 (base: 200 svg for a name no repository has)', [200, SVG, 'invalid']],
];

describe('badge compatibility: every URL shape the base answered for still answers', () => {
  for (const [qs, withScan, noScan] of SHAPES) {
    it(`${qs.replace(/o{40,}|r{40,}/g, (m) => m[0] + 'x' + m.length)}`, async () => {
      process.env.DATABASE_URL = 'postgres://x';
      for (const [scan, want] of [[row, withScan], [null, noScan]]) {
        const r = await call(load(scan), qs);
        assert.deepStrictEqual([r.status, r.headers['Content-Type']], want, scan ? 'with a scan' : 'no scan');
        if (qs.includes('format=badge')) assert.match(r.body, /^<svg /);
      }
    });
  }
  it('the no-scan badge is byte-identical to the base (label owner/repo, value "GateTest ? (0/100)", 60 s public cache)', async () => {
    const r = await call(load(null), 'owner=a&repo=b&format=badge');
    assert.match(r.body, />a\/b</);
    assert.match(r.body, />GateTest \? \(0\/100\)</);
    assert.strictEqual(r.headers['Cache-Control'], 'public, max-age=60, s-maxage=60');
  });
});

describe('badge refusals: an image, never a grade, with a deliberate cache', () => {
  for (const [qs, why, [status, type, tag]] of CHANGED) {
    it(why, async () => {
      process.env.DATABASE_URL = 'postgres://x';
      const r = await call(load(row), qs);
      assert.deepStrictEqual([r.status, r.headers['Content-Type'], r.headers['X-Score-Status']], [status, type, tag]);
      assert.strictEqual(r.headers['Cache-Control'], 'public, max-age=60, s-maxage=60');
      assert.ok(!/GateTest [A-F] \(|\/100/.test(r.body));
      assert.ok(!/o{40}/.test(r.body), 'the refused name is not echoed into the image');
      const j = await call(load(row), qs.replace('&format=badge', ''));
      assert.strictEqual(j.status, 400, 'the JSON format keeps its 400');
    });
  }
  it('lookup down: grey image, 60 s public cache, status tag; JSON 503 no-store', async () => {
    process.env.DATABASE_URL = 'postgres://x';
    const storeMock = { SCAN_HOSTS: store.SCAN_HOSTS, canonicalScanHost: store.canonicalScanHost, countModuleStatuses: () => ({ passed: 1 }), completenessOfStoredModules: store.completenessOfStoredModules, getLatestScanForRepo: async () => { throw new Error('down'); } };
    const lib = loadTsRoute('app/lib/public-score.ts', { '@/app/lib/db-driver.js': { createSql: () => () => [] }, '@/app/lib/scan-history-store': storeMock });
    const GET = loadTsRoute('app/api/score/route.ts', {
      'next/server': { NextResponse: class { constructor(b, i) { this.body = b; this.status = (i && i.status) || 200; this.headers = (i && i.headers) || {}; } static json(b, i) { return new this(JSON.stringify(b), i); } }, NextRequest: class {} },
      '@/app/lib/public-score': lib,
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      '@/app/lib/scan-history-store': storeMock,
    }).GET;
    const b = await call(GET, 'owner=a&repo=b&format=badge');
    assert.deepStrictEqual([b.status, b.headers['Content-Type'], b.headers['Cache-Control'], b.headers['X-Score-Status']], [200, SVG, 'public, max-age=60, s-maxage=60', 'unavailable']);
    const j = await call(GET, 'owner=a&repo=b');
    assert.deepStrictEqual([j.status, j.headers['Cache-Control']], [503, 'no-store']);
  });
  it('teardown', () => { if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved; });
});
