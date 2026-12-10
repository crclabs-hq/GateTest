'use strict';

/**
 * GT-F.84 — a stored scan row that was cut short keeps no letter, on read.
 *
 * GT-F.15 made the WRITE path store `score = null` for a cut, report-only or
 * fallback scan. A row stored before it kept `100 - 5 * issues`, and every
 * read path (both badge routes, the scan status API, the dashboard) printed
 * its letter until the next scan. The read path now judges the row by what a
 * `scans` row actually stores (`score`, `results`), through one function,
 * `storedGradeWithheldOf` in gate-verdict.js.
 *
 * Every case is half of a control pair: the legacy cut row reads "partial /
 * not checked" with no letter, and the full scan beside it keeps its letter.
 * A test that only showed the withheld row would also pass if the code
 * withheld every grade.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const ledger = require('./helpers/schema-ledger');

// The badge's visibility gate asks the migration ledger for 0009 (scan_history.visibility, repo_visibility_marks).
beforeEach(() => ledger.at(9));
afterEach(() => ledger.reset());
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const gv = require('../website/app/lib/gate-verdict');
const gs = require('../src/core/gate-status');
const { loadTsRoute } = require('./helpers/load-ts-route');

const REPO_ROOT = path.join(__dirname, '..');
const readRepo = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

const RAN = (name = 'syntax') => ({ name, status: 'passed', checks: 4, issues: 0, duration: 5 });
const BUDGET_SKIPPED = (name) => ({ name, status: 'skipped', checks: 0, issues: 0, duration: 0, skipped: gs.BUDGET_SKIP_REASON });
const NOT_APPLICABLE = (name) => ({ name, status: 'skipped', checks: 0, issues: 0, duration: 0, skipped: 'no live site to probe' });

/** A scans row as it was stored before GT-F.15: a number, whatever was cut. */
const legacyRow = (results, score = 100) => ({ score, results, status: 'completed' });

describe('storedGradeWithheldOf — what a stored row says about its own grade', () => {
  it('a legacy row whose modules the time budget skipped (all of them) is NOT_CHECKED', () => {
    assert.equal(gv.storedGradeWithheldOf(legacyRow([BUDGET_SKIPPED('a'), BUDGET_SKIPPED('b')])), 'NOT_CHECKED');
  });
  it('a legacy row where some modules ran and the rest were budget-skipped is PARTIAL', () => {
    assert.equal(gv.storedGradeWithheldOf(legacyRow([RAN('a'), BUDGET_SKIPPED('b')])), 'PARTIAL');
  });
  it('a legacy row with ZERO modules checked nothing, whatever number it stored (an empty scan was 100)', () => {
    assert.equal(gv.storedGradeWithheldOf(legacyRow([], 100)), 'NOT_CHECKED');
  });
  it('a row with no score is withheld (the GT-F.15 write path)', () => {
    assert.equal(gv.storedGradeWithheldOf({ score: null, results: [RAN()], status: 'completed' }), 'NOT_CHECKED');
    assert.equal(gv.storedGradeWithheldOf({ score: undefined, results: [RAN()] }), 'NOT_CHECKED');
  });
  it('a row that carries the engine verdict (engine, engineMeta, partial) is judged by the one gradeWithheldOf answer', () => {
    assert.equal(gv.storedGradeWithheldOf({ score: 95, results: [RAN()], engineMeta: { gateStatus: 'PARTIAL' } }), 'PARTIAL');
    assert.equal(gv.storedGradeWithheldOf({ score: 95, results: [RAN()], engine: 'runTier' }), 'PARTIAL');
    assert.equal(gv.storedGradeWithheldOf({ score: 95, results: [RAN()], partial: { status: 'NOT_CHECKED' } }), 'NOT_CHECKED');
    assert.equal(gv.storedGradeWithheldOf({ score: 95, results: [RAN()], engineMeta: { gateStatus: 'REPORT_ONLY' } }), 'REPORT_ONLY');
  });

  // Controls — each is the idiom beside a rule above that must stay quiet.
  it('control: a full scan (every module ran) keeps its grade', () => {
    assert.equal(gv.storedGradeWithheldOf(legacyRow([RAN('a'), RAN('b'), RAN('c')], 100)), null);
    assert.equal(gv.storedGradeWithheldOf(legacyRow([RAN('a'), RAN('b')], 85)), null);
  });
  it('control: a module skipped because it does not apply (not the budget) is not a cut', () => {
    assert.equal(gv.storedGradeWithheldOf(legacyRow([RAN('a'), NOT_APPLICABLE('b')])), null);
  });
  it('control: a full-engine verdict row (engine cli, PASSED) keeps its grade', () => {
    assert.equal(gv.storedGradeWithheldOf({ score: 100, results: [RAN()], engine: 'cli', engineMeta: { gateStatus: 'PASSED' } }), null);
  });
  it('control: a pending or failed row is never "cut" (it has no score because it has no result)', () => {
    assert.equal(gv.storedGradeWithheldOf({ status: 'pending', score: null, results: null }), null);
    assert.equal(gv.storedGradeWithheldOf({ status: 'failed', score: null, results: [] }), null);
  });
  it('a row whose results are missing or unreadable cannot be told from a full scan and keeps its grade', () => {
    // The limit, stated as a test: nothing in such a row marks a cut, and
    // withholding every old grade would strip full scans (see the report).
    assert.equal(gv.storedGradeWithheldOf({ score: 100, results: null }), null);
    assert.equal(gv.storedGradeWithheldOf({ score: 100 }), null);
    assert.equal(gv.storedGradeWithheldOf({ score: 100, results: 'not-json' }), null);
  });
  it('no row at all is not withheld', () => {
    assert.equal(gv.storedGradeWithheldOf(null), null);
    assert.equal(gv.storedGradeWithheldOf(undefined), null);
  });

  it('storedScoreForRead: the number for a full row, null for a withheld one', () => {
    assert.equal(gv.storedScoreForRead(legacyRow([RAN()], 100)), 100);
    assert.equal(gv.storedScoreForRead(legacyRow([RAN()], 85)), 85);
    assert.equal(gv.storedScoreForRead(legacyRow([], 100)), null);
    assert.equal(gv.storedScoreForRead(legacyRow([RAN(), BUDGET_SKIPPED('b')], 100)), null);
    assert.equal(gv.storedScoreForRead({ score: null, results: [RAN()] }), null);
  });
});

describe('one definition of the budget skip reason', () => {
  it('gate-status.js owns it and gate-verdict.js re-exports the same value', () => {
    assert.equal(gs.BUDGET_SKIP_REASON, 'scan time budget exceeded');
    assert.equal(gv.BUDGET_SKIP_REASON, gs.BUDGET_SKIP_REASON);
  });
  it('the in-memory runner writes the reason from the constant, not its own literal', () => {
    const src = readRepo('website/app/lib/scan-modules/index.ts');
    assert.match(src, /skipped: BUDGET_SKIP_REASON/);
    assert.doesNotMatch(src, /["']scan time budget exceeded["']/);
  });
  it('no read path writes a second copy of the literal', () => {
    for (const rel of [
      'website/app/lib/gate-verdict.js',
      'website/app/badge/[owner]/[repo]/route.ts',
      'website/app/api/badge/[repo]/route.ts',
      'website/app/api/scan/status/route.ts',
      'website/app/api/dashboard/route.ts',
    ]) {
      assert.doesNotMatch(readRepo(rel), /['"`]scan time budget exceeded['"`]/, rel);
    }
  });
});

describe('the two badge routes read the stored row, not just its number', () => {
  class FakeResponse { constructor(body, init) { this.body = body; this.init = init; } }
  const nextServer = { NextResponse: FakeResponse, NextRequest: class {} };
  const badgeSvg = () => loadTsRoute('app/lib/badge-svg.ts');
  // Both queries a badge sends (the public-visibility gate on scan_history, then `scans`) get these rows;
  // the repository counts as public so the stored-score behaviour under test is what is exercised.
  const dbWith = (rows) => ({ getDb: () => async () => rows.map((r) => ({ visibility: 'public', repo_url: 'https://github.com/o/r', ...r })) });
  const at = () => new Date().toISOString();

  function ownerRepoGet(rows) {
    const route = loadTsRoute('app/badge/[owner]/[repo]/route.ts', {
      'next/server': nextServer,
      '@/app/lib/db': dbWith(rows),
      '@/app/lib/badge-svg': badgeSvg(),
    });
    return route.GET({}, { params: Promise.resolve({ owner: 'o', repo: 'r' }) });
  }
  function apiBadgeGet(rows) {
    const route = loadTsRoute('app/api/badge/[repo]/route.ts', {
      'next/server': nextServer,
      '../../../lib/db': dbWith(rows),
      '../../../lib/badge-svg': badgeSvg(),
    });
    return route.GET({ nextUrl: { searchParams: new URLSearchParams('repo=o/r') } });
  }
  const LETTER = />(?:A\+|A|A-|B\+|B|B-|C\+|C|C-|D\+|D|D-|F)</;

  // Rows as they were stored BEFORE GT-F.15: a score of 100, a cut behind it.
  const legacyCut = (results) => [{ score: 100, results, completed_at: at() }];
  const budgetCutRow = () => legacyCut([RAN('a'), BUDGET_SKIPPED('b'), BUDGET_SKIPPED('c')]);
  const zeroModuleRow = () => legacyCut([]);
  const fullRow = () => [{ score: 100, results: [RAN('a'), RAN('b'), RAN('c')], completed_at: at() }];

  for (const [label, rows] of [['a budget-cut row (score 100)', budgetCutRow], ['a zero-module row (score 100)', zeroModuleRow]]) {
    it(`/badge/:owner/:repo: ${label} reads "partial / not checked", no letter, no issue count`, async () => {
      const svg = (await ownerRepoGet(rows())).body;
      assert.match(svg, /partial \/ not checked/);
      assert.doesNotMatch(svg, LETTER);
      assert.doesNotMatch(svg, /scored|issues? ·|100\/100/);
    });
    it(`/api/badge/:repo: ${label} reads "partial / not checked", no letter`, async () => {
      const svg = (await apiBadgeGet(rows())).body;
      assert.match(svg, /partial \/ not checked/);
      assert.doesNotMatch(svg, /A\+|\(100\)/);
    });
  }

  it('/badge/:owner/:repo: control — a full row of the same score still shows its letter and score', async () => {
    const svg = (await ownerRepoGet(fullRow())).body;
    assert.match(svg, />A\+</);
    assert.match(svg, /scored A\+ \(100\/100\)/);
    assert.doesNotMatch(svg, /partial \/ not checked/);
  });
  it('/api/badge/:repo: control — a full row of the same score still shows its letter', async () => {
    const svg = (await apiBadgeGet(fullRow())).body;
    assert.match(svg, /A\+ \(100\)/);
    assert.doesNotMatch(svg, /partial/);
  });
  it('control: a module skipped for another reason leaves the letter alone, on both routes', async () => {
    const rows = [{ score: 95, results: [RAN('a'), NOT_APPLICABLE('b')], completed_at: at() }];
    assert.match((await ownerRepoGet(rows)).body, />A\+</);
    assert.match((await apiBadgeGet(rows)).body, /A\+ \(95\)/);
  });
  it('control: no scan at all is still "needs account scan" / "not scanned", not "partial"', async () => {
    assert.match((await ownerRepoGet([])).body, /needs account scan/);
    assert.match((await apiBadgeGet([])).body, /not scanned/);
  });
  it('/api/badge/:repo reads `results` (the judgment needs the modules, not only the score)', () => {
    // GT-C.26: the one badge query moved into lib/badge-verdict.js; the route reads through it.
    assert.match(readRepo('website/app/lib/badge-verdict.js'), /SELECT repo_url, score, results, completed_at, created_at\s+FROM scans/);
    assert.match(readRepo('website/app/api/badge/[repo]/route.ts'), /loadBadgeVerdict/);
  });
});

describe('/api/scan/status returns no score and says why for a stored cut scan', () => {
  class FakeResponse { constructor(body, init) { this.body = body; this.init = init; } static json(body, init) { return { json: body, init }; } }
  const nextServer = { NextResponse: FakeResponse, NextRequest: class {} };

  async function status(row) {
    const route = loadTsRoute('app/api/scan/status/route.ts', {
      'next/server': nextServer,
      '../../../lib/db': { getDb: () => async () => [row] },
    });
    return (await route.GET({ nextUrl: { searchParams: new URLSearchParams('id=cs_1') } })).json;
  }
  const done = (over) => ({ id: 's', session_id: 'cs_1', repo_url: 'o/r', tier: 'full', status: 'completed', duration_ms: 10, modules_run: [], created_at: new Date(), completed_at: new Date(), summary: '', ...over });

  it('a legacy budget-cut row: score null, gradeWithheld says why', async () => {
    const body = await status(done({ score: 100, results: [RAN('a'), BUDGET_SKIPPED('b')] }));
    assert.equal(body.score, null);
    assert.equal(body.gradeWithheld, 'PARTIAL');
  });
  it('a legacy zero-module row: score null, NOT_CHECKED', async () => {
    const body = await status(done({ score: 100, results: [] }));
    assert.equal(body.score, null);
    assert.equal(body.gradeWithheld, 'NOT_CHECKED');
  });
  it('control: a full row keeps its score and withholds nothing', async () => {
    const body = await status(done({ score: 100, results: [RAN('a'), RAN('b')] }));
    assert.equal(body.score, 100);
    assert.equal(body.gradeWithheld, null);
  });
  it('control: a failed row is not a cut row (no reason invented for it)', async () => {
    const body = await status(done({ status: 'failed', score: null, results: null, summary: 'boom' }));
    assert.equal(body.gradeWithheld, null);
    assert.equal(body.status, 'failed');
  });
});

describe('/api/dashboard returns no score and says why for a stored cut scan', () => {
  class FakeResponse { static json(body, init) { return { json: body, init }; } }
  const nextServer = { NextResponse: FakeResponse, NextRequest: class {} };

  async function dashboard(scanRows) {
    let call = 0;
    const customerSession = {
      getOAuthConfig: () => ({ ok: true, config: { sessionSecret: 's' } }),
      verifyCustomerSession: () => ({ e: 'a@b.co', ev: true }), // a verified session: the dashboard only reads a verified address's scans
      CUSTOMER_COOKIE_NAME: 'c',
    };
    const verifiedAccount = loadTsRoute('app/lib/verified-account.ts', {
      'next/headers': { cookies: async () => ({ get: () => ({ value: 'tok' }) }) },
      'next/server': nextServer,
      './customer-session': customerSession,
    });
    const fakeSql = (strings) => {
      const text = Array.isArray(strings) ? strings.join('?') : String(strings);
      if (text.includes('set_config')) return Promise.resolve([]);
      return Promise.resolve(call++ === 0 ? scanRows : []);
    };
    fakeSql.transaction = (queriesOrFn) => Promise.all(typeof queriesOrFn === 'function' ? queriesOrFn(fakeSql) : queriesOrFn);
    const route = loadTsRoute('app/api/dashboard/route.ts', {
      'next/server': nextServer,
      'next/headers': { cookies: async () => ({ get: () => ({ value: 'tok' }) }) },
      '../../lib/db': { getDb: () => fakeSql },
      '../../lib/customer-session': customerSession,
      '../../lib/verified-account': verifiedAccount,
      '@/app/lib/password-auth-http': { csrfOk: () => true },
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
    });
    return (await route.POST({})).json.scans;
  }
  const row = (over) => ({ id: 'x', session_id: 's', repo_url: 'o/r', tier: 'full', status: 'completed', score: 100, results: [RAN()], ...over });

  it('a legacy cut row: score null, the reason and its words, and `results` is not sent', async () => {
    const [cut] = await dashboard([row({ results: [RAN('a'), BUDGET_SKIPPED('b')] })]);
    assert.equal(cut.score, null);
    assert.equal(cut.grade_withheld, 'PARTIAL');
    assert.equal(cut.grade_withheld_text, 'partial / not checked');
    assert.equal('results' in cut, false);
  });
  it('control: a full row keeps its score; a pending row has no reason', async () => {
    const [full, pending] = await dashboard([row({}), row({ status: 'pending', score: null, results: null })]);
    assert.equal(full.score, 100);
    assert.equal(full.grade_withheld, null);
    assert.equal(full.grade_withheld_text, null);
    assert.equal(pending.score, null);
    assert.equal(pending.grade_withheld, null);
  });
});
