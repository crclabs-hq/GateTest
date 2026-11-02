// =============================================================================
// /api/badge must never render a verdict it did not compute
// =============================================================================
// GET /api/badge?status=passing used to render a green "GateTest | passing"
// shield straight from the query string — no repo, no lookup, no scan. Anyone
// could paste it into any README and display GateTest's certification of code
// GateTest had never seen. The real verdict lives at /badge/{owner}/{repo}.svg.
//
// The route is TypeScript and node's test runner does not load it, so this
// transpiles the handler's own source and runs GET against real query strings. Every assertion is about the bytes a
// README would actually display.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const ROUTE = path.join(ROOT, 'website/app/api/badge/route.ts');

// Same idiom as legacy-domain-redirect.test.js: CI runs `cd website && npm ci`
// before the suite, so the website's own TypeScript is there to transpile with.
const ts = require(path.join(ROOT, 'website', 'node_modules', 'typescript'));

function loadTs(file, localRequire) {
  const out = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', out)(mod, mod.exports, localRequire);
  return mod.exports;
}

// Minimal stand-in for the one next/server name the route uses at runtime.
class FakeResponse {
  constructor(body, init = {}) { this.body = body; this.status = init.status || 200; this.headers = init.headers || {}; }
  static redirect(url, init = {}) { const r = new FakeResponse(null, init); r.location = String(url); return r; }
}

const badgeSvg = loadTs(path.join(ROOT, 'website/app/lib/badge-svg.ts'), require);
const { GET } = loadTs(ROUTE, (id) => {
  if (id === 'next/server') return { NextResponse: FakeResponse, NextRequest: class {} };
  if (id === '../../lib/badge-svg') return badgeSvg;
  if (id === '@/app/lib/site-url') return require(path.join(ROOT, 'website/app/lib/site-url.js'));
  throw new Error(`unexpected import in badge route: ${id}`);
});

const VERDICT_GREENS = ['#22c55e', '#10b981'];

async function badge(query) {
  const nextUrl = new URL(`https://gatetest.example/api/badge${query}`);
  return GET({ nextUrl });
}

describe('/api/badge?status= cannot mint a verdict', () => {
  for (const forged of ['passing', 'failing', 'scanning', 'blocked', 'A+', 'certified secure']) {
    it(`?status=${forged} renders grey "unverified", not the caller's text`, async () => {
      const res = await badge(`?status=${encodeURIComponent(forged)}`);
      assert.strictEqual(res.status, 200, 'still an image, so existing READMEs do not break');
      assert.match(res.body, /<title>GateTest: unverified<\/title>/);
      assert.ok(!res.body.includes(`>${forged}<`), `caller text "${forged}" must not appear on the badge`);
      for (const green of VERDICT_GREENS) assert.ok(!res.body.includes(green), `must not be ${green}`);
    });
  }

  it('a custom label cannot pair with a verdict either', async () => {
    const res = await badge('?label=AnyProduct&status=passing');
    assert.ok(!res.body.includes('>passing<'));
    assert.match(res.body, />unverified</);
  });

  it('?modules= accepts only a number, never words', async () => {
    const ok = await badge('?modules=42');
    assert.match(ok.body, />42 modules</);
    const forged = await badge(`?modules=${encodeURIComponent('A+ grade,')}`);
    assert.ok(!forged.body.includes('A+'), 'words in ?modules= must not reach the badge');
    assert.match(forged.body, />quality gate</);
  });

  it('?repo= still redirects to the graded badge (unchanged)', async () => {
    const res = await badge('?repo=crclabs-hq/GateTest');
    assert.strictEqual(res.status, 307);
    assert.match(res.location, /\/badge\/crclabs-hq\/GateTest\.svg$/);
    // The host is the platform's own (siteUrl()), never the request's Host-derived origin.
    const { siteUrl } = require(path.join(ROOT, 'website/app/lib/site-url.js'));
    assert.strictEqual(res.location, siteUrl('/badge/crclabs-hq/GateTest.svg'));
    assert.doesNotMatch(res.location, /gatetest\.example/);
  });
});

describe('the route source', () => {
  // Code only — the comment that explains the old bug quotes it on purpose.
  const src = ts.transpileModule(fs.readFileSync(ROUTE, 'utf8'), {
    compilerOptions: { removeComments: true, target: ts.ScriptTarget.ES2020 },
  }).outputText;
  it('has no verdict colour map left to index with a query string', () => {
    assert.doesNotMatch(src, /COLORS\[status\]\s*\|\|/);
    assert.doesNotMatch(src, /message\s*=\s*status\s*;/);
  });
});
