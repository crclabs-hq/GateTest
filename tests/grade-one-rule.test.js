'use strict';

// Craig 2026-11-22: a grade is green only when every check ran; otherwise it is amber "Passed, N not checked";
// D/F stay rose; the definition lives in one place. This pins the three places that used to keep their own copy:
// the public /score + /api/score band, the two Tailwind band choices, and the digest's module-status test.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsRoute, WEB } = require('./helpers/load-ts-route');

const store = require(path.join(WEB, 'app/lib/scan-history-store.js'));
const { GRADE_COLORS, PARTIAL_COLOR } = require(path.join(WEB, 'app/lib/scan-grade.js'));
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8');

function lib(row) {
  return loadTsRoute('app/lib/public-score.ts', {
    '@/app/lib/db-driver.js': { createSql: () => async () => [row] },
    '@/app/lib/scan-history-store': { ...store, getLatestScanForRepo: async () => row },
  });
}
const mods = (n, bad = 0) => Array.from({ length: n }, (_, i) => ({ name: `m${i}`, status: i < bad ? 'skipped' : 'passed' }));
const row = (module_summary, issues = 0, ageDays = 0) => ({ tier: 'full', total_issues: issues, total_modules: module_summary ? module_summary.length : 10, module_summary, scannedAt: new Date(Date.now() - ageDays * 86400e3).toISOString() });

async function score(r) {
  const saved = process.env.DATABASE_URL; process.env.DATABASE_URL = 'postgres://fake';
  try { return await lib(r).publicScoreFor('acme', 'open', 'github.com'); } finally { if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved; }
}

test('/score complete -> green, no qualifier (control)', async () => {
  const s = await score(row(mods(10)));
  assert.equal(s.grade, 'A');
  assert.equal(s.color, GRADE_COLORS.A);
  assert.equal(s.qualifier, null);
});

test('/score partial -> amber "Passed, N not checked"', async () => {
  const s = await score(row(mods(10, 3)));
  assert.equal(s.color, PARTIAL_COLOR);
  assert.equal(s.qualifier, 'Passed, 3 not checked');
});

test('/score partial F -> rose, no "Passed"', async () => {
  const s = await score(row(mods(10, 3), 12, 40)); // old, issue-ridden scan: score < 40
  assert.equal(s.grade, 'F');
  assert.equal(s.color, GRADE_COLORS.F);
  assert.equal(s.qualifier, '3 not checked');
});

test('/score with no module summary is never green', async () => {
  const s = await score(row(null));
  assert.equal(s.color, PARTIAL_COLOR);
  assert.equal(s.qualifier, 'Passed, coverage not recorded');
});

test('the page shows the qualifier from the score body', () => {
  assert.match(read('app/score/[owner]/[repo]/page.tsx'), /data\.qualifier/);
});

test('the cards use the one Tailwind helper and no longer pick PARTIAL_COLORS themselves', () => {
  for (const f of ['app/components/url-scan-flow-cards.tsx', 'app/components/SiteGradeCard.tsx']) {
    const src = read(f);
    assert.match(src, /gradeBandClasses\(/, f);
    assert.doesNotMatch(src, /PARTIAL_COLORS|NO_GRADE_COLORS/, f);
  }
});

test('gradeBandClasses: control pair', () => {
  const ts = require(path.join(WEB, 'node_modules/typescript'));
  const code = ts.transpileModule(read('app/components/url-scan-flow-types.ts'), { compilerOptions: { module: 'commonjs', target: 'es2020' } }).outputText;
  const m = { exports: {} };
  new Function('module', 'exports', 'require', code)(m, m.exports, require);
  const { gradeBandClasses, GRADE_COLORS: G, PARTIAL_COLORS, NO_GRADE_COLORS } = m.exports;
  assert.equal(gradeBandClasses('A', 'complete'), G.A);
  assert.equal(gradeBandClasses('A', 'partial'), PARTIAL_COLORS);
  assert.equal(gradeBandClasses('F', 'partial'), G.F);
  assert.equal(gradeBandClasses('A', 'none'), NO_GRADE_COLORS);
  assert.equal(gradeBandClasses(null, 'complete'), NO_GRADE_COLORS);
});

test('the digest classifies module status through the store, with no copy of its own', () => {
  const src = read('app/lib/weekly-digest.js');
  assert.match(src, /completenessOfStoredModules/);
  assert.doesNotMatch(src, /toLowerCase\(\)/);
  const c = store.completenessOfStoredModules([{ status: 'passed' }, { status: 'FAIL' }, { status: 'skipped' }, { status: 'passed', crashed: true }, { status: 'weird' }]);
  assert.equal(c.state, 'partial');
  assert.equal(c.notCheckedCount, 3);
  assert.equal(store.completenessOfStoredModules([]).state, 'unknown');
});
