'use strict';

// The site grade card and the weekly digest take their band from the SAME
// completeness definition, colour and wording as the scan card (Doctrine #4):
// complete -> green/teal, partial -> amber "Passed, N not checked", partial
// D/F -> rose with no "Passed", and a digest with no coverage data is unknown
// and never green.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const wsite = path.join(__dirname, '../website');
const ts = require(path.join(wsite, 'node_modules/typescript'));
const React = require(path.join(wsite, 'node_modules/react'));
const { renderToString } = require(path.join(wsite, 'node_modules/react-dom/server'));
const { GRADE_COLORS, PARTIAL_COLOR, gradeBandColor } = require('../website/app/lib/scan-grade');
const { completenessOf } = require('../website/app/lib/health-score');
const { buildDigestEmailHtml, buildDigestEmailText } = require('../website/app/lib/digest-mailer');
const { buildTrendFromHistory } = require('../website/app/lib/weekly-digest');

function loadCard() {
  const origLoad = Module._load;
  const origTsx = Module._extensions['.tsx'];
  const origTs = Module._extensions['.ts'];
  const compile = (m, f) => m._compile(ts.transpileModule(fs.readFileSync(f, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
  }).outputText, f);
  Module._extensions['.tsx'] = compile;
  Module._extensions['.ts'] = compile;
  Module._load = function (req, parent, isMain) {
    if (req.startsWith('@/')) return origLoad.call(this, path.join(wsite, req.slice(2)), parent, isMain);
    if (req === 'react' || req.startsWith('react/')) return origLoad.call(this, path.join(wsite, 'node_modules', req), parent, isMain);
    return origLoad.apply(this, arguments);
  };
  try { return require('../website/app/components/SiteGradeCard.tsx'); }
  finally { Module._load = origLoad; Module._extensions['.tsx'] = origTsx; if (origTs) Module._extensions['.ts'] = origTs; }
}
const { SiteGradeCard } = loadCard();

const CATS = require('../website/app/lib/site-grade').CATEGORIES;
function siteGrade(grade, score, notCheckedIds) {
  const categories = {};
  for (const id of CATS) {
    const off = notCheckedIds.includes(id);
    categories[id] = off
      ? { checked: false, grade: null, score: null, reason: 'the page could not be read', deductions: [] }
      : { checked: true, grade, score, reason: null, deductions: [] };
  }
  return {
    rubricVersion: 1, grade, score, categories,
    checkedCount: CATS.length - notCheckedIds.length, totalCategories: CATS.length,
    notChecked: notCheckedIds.map((category) => ({ category, reason: 'the page could not be read' })),
    withheldReason: null, ceilings: [], summary: 'summary line',
  };
}
const render = (sg) => renderToString(React.createElement(SiteGradeCard, {
  siteGrade: sg, targetUrl: 'https://example.com', scannedAt: '2026-11-22T00:00:00Z', getShareUrl: () => 'x',
}));
const wrapperClass = (h) => h.match(/<section[^>]*class="([^"]*)"/)[1];

test('site card: complete grade keeps its green/lime band (control)', () => {
  const h = render(siteGrade('A', 95, []));
  assert.match(wrapperClass(h), /bg-emerald-500\/10/);
  assert.doesNotMatch(h, /Passed,/);
  assert.doesNotMatch(wrapperClass(h), /amber/);
});

test('site card: partial passing grade is amber "Passed, N not checked", never green', () => {
  const h = render(siteGrade('B', 80, ['perf']));
  assert.match(wrapperClass(h), /bg-amber-500\/10/);
  assert.match(wrapperClass(h), /ring-amber-400\/40/);
  assert.doesNotMatch(wrapperClass(h), /lime|emerald/);
  assert.match(h, /bg-amber-500/);
  assert.match(h, /Passed, 1 not checked/);
});

test('site card: partial F stays rose and never says Passed', () => {
  const h = render(siteGrade('F', 20, ['perf', 'tls']));
  assert.match(wrapperClass(h), /bg-rose-500\/10/);
  assert.match(h, /2 not checked/);
  assert.doesNotMatch(h, /Passed,/);
});

test('site card: nothing checked shows "Not graded", no coloured grade', () => {
  const sg = { ...siteGrade(null, null, CATS), grade: null, score: null, withheldReason: 'too few categories' };
  const h = render(sg);
  assert.match(h, /Not graded/);
  assert.doesNotMatch(wrapperClass(h), /amber|emerald|lime|rose/);
});

test('one definition: the site card imports completeness and wording, it does not redefine them', () => {
  const src = fs.readFileSync(path.join(wsite, 'app/components/SiteGradeCard.tsx'), 'utf8');
  assert.match(src, /completenessOf/);
  assert.match(src, /partialPhrase/);
  assert.match(src, /gradeBandClasses\(siteGrade\.grade, completeness\.state\)/);
  assert.doesNotMatch(src, /PARTIAL_COLORS/);
});

// ── digest ──────────────────────────────────────────────────────────────────
const BASE = { repoLabel: 'acme/api', trend: 'stable', netDelta: 0, scansInWindow: 3, grade: 'A', score: 96 };
const complete = completenessOf({ totalModules: 10, notChecked: [] });
const partial = completenessOf({ totalModules: 10, notChecked: ['a', 'b', 'c'] });
const gradeBox = (h) => h.match(/Health grade:[\s\S]*?<\/div>/)[0];

test('digest: complete coverage gives the green A (control)', () => {
  const box = gradeBox(buildDigestEmailHtml({ ...BASE, completeness: complete }));
  assert.ok(box.includes(GRADE_COLORS.A));
  assert.doesNotMatch(box, /not checked|coverage not recorded/);
});

test('digest: partial coverage is amber "Passed, 3 not checked", never green', () => {
  const html = buildDigestEmailHtml({ ...BASE, completeness: partial });
  const box = gradeBox(html);
  assert.ok(box.includes(PARTIAL_COLOR));
  assert.ok(!box.includes(GRADE_COLORS.A));
  assert.match(box, /Passed, 3 not checked/);
  assert.match(buildDigestEmailText({ ...BASE, completeness: partial }), /Health grade:\s+A \(96\/100\) · Passed, 3 not checked/);
});

test('digest: partial F is rose with no "Passed"', () => {
  const box = gradeBox(buildDigestEmailHtml({ ...BASE, grade: 'F', score: 10, completeness: partial }));
  assert.ok(box.includes(GRADE_COLORS.F));
  assert.match(box, /3 not checked/);
  assert.doesNotMatch(box, /Passed,/);
});

test('digest: no coverage data is unknown and never green', () => {
  for (const grade of ['A', 'B']) {
    const box = gradeBox(buildDigestEmailHtml({ ...BASE, grade })); // no completeness at all
    assert.ok(box.includes(PARTIAL_COLOR), grade);
    assert.ok(!box.includes(GRADE_COLORS[grade]), grade);
    assert.match(box, /coverage not recorded/);
  }
  const f = gradeBox(buildDigestEmailHtml({ ...BASE, grade: 'F', score: 5 }));
  assert.ok(f.includes(GRADE_COLORS.F));
});

test('digest trend: coverage comes from the stored module summary', () => {
  const row = (summary) => ({ scanned_at: new Date().toISOString(), total_issues: 0, module_summary: summary });
  const full = buildTrendFromHistory([row([{ name: 'a', status: 'passed', issues: 0 }, { name: 'b', status: 'passed', issues: 0 }])]);
  assert.equal(full.completeness.state, 'complete');
  assert.equal(full.lastGrade, 'A');
  const part = buildTrendFromHistory([row([{ name: 'a', status: 'passed', issues: 0 }, { name: 'b', status: 'skipped', issues: 0 }])]);
  assert.equal(part.completeness.state, 'partial');
  assert.equal(part.completeness.notCheckedCount, 1);
  const none = buildTrendFromHistory([row([])]);
  assert.equal(none.completeness.state, 'unknown');
});

test('gradeBandColor: unknown is never green for A-C, D/F keep their colour', () => {
  assert.equal(gradeBandColor('A', 'unknown'), PARTIAL_COLOR);
  assert.equal(gradeBandColor('D', 'unknown'), GRADE_COLORS.D);
  assert.equal(gradeBandColor('A', 'complete'), GRADE_COLORS.A);
  assert.equal(gradeBandColor('A', 'none'), '#6b7280');
});
