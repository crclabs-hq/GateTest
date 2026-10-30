'use strict';
// GT-F.101 — the weekly digest never grades a week that had a cut or partial scan.
const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const { buildTrendFromHistory } = require('../website/app/lib/weekly-digest');
const { buildDigestEmailHtml, buildDigestEmailText } = require('../website/app/lib/digest-mailer');
const { BUDGET_SKIP_REASON } = require('../website/app/lib/gate-verdict');

const hoursAgo = (h) => new Date(Date.now() - h * 3600_000).toISOString();
const full = (h, issues) => ({ scanned_at: hoursAgo(h), total_issues: issues, total_modules: 2,
  module_summary: [{ name: 'a', status: 'passed', issues: 0 }, { name: 'b', status: 'passed', issues }] });
const cut = (h, issues) => ({ scanned_at: hoursAgo(h), total_issues: issues, total_modules: 2,
  module_summary: [{ name: 'a', status: 'passed', issues },
    { name: 'b', status: 'skipped', issues: 0, skipped: BUDGET_SKIP_REASON }] });
const crashed = (h) => ({ scanned_at: hoursAgo(h), total_issues: 0, total_modules: 2,
  module_summary: [{ name: 'a', status: 'passed', issues: 0 }, { name: 'b', status: 'failed', issues: 0, crashed: 'threw' }] });

describe('weekly digest withholds the grade for a cut week (GT-F.101)', () => {
  test('control: a week of complete scans is graded as before', () => {
    const t = buildTrendFromHistory([full(1, 0), full(30, 2)]);
    assert.equal(t.lastGrade, 'A');
    assert.equal(t.lastScore, 100);
    assert.equal(t.gradeNote, null);
    assert.equal(t.cutScansInWindow, 0);
  });

  test('a budget-cut scan with few issues is not an A: grade withheld and said', () => {
    const t = buildTrendFromHistory([cut(1, 0), full(30, 20)]);
    assert.equal(t.lastGrade, null);
    assert.equal(t.lastScore, null);
    assert.match(t.gradeNote, /Not checked/);
    assert.match(t.gradeNote, /not a pass/);
    assert.equal(t.cutScansInWindow, 1);
    assert.equal(t.scansInWindow, 2);
  });

  test('a crashed-module scan is withheld too', () => {
    const t = buildTrendFromHistory([crashed(1)]);
    assert.equal(t.lastGrade, null);
    assert.match(t.gradeNote, /Not checked/);
  });

  test('a cut scan is not a trend point: it cannot read as improving', () => {
    const t = buildTrendFromHistory([cut(1, 0), full(30, 20)]);
    assert.notEqual(t.trend, 'improving');
    assert.equal(t.netDelta, 0);
  });

  test('a week of only cut scans is insufficient-data, not stable', () => {
    const t = buildTrendFromHistory([cut(1, 0), cut(30, 0)]);
    assert.equal(t.trend, 'insufficient-data');
    assert.equal(t.lastGrade, null);
    assert.equal(t.cutScansInWindow, 2);
  });

  test('the mailer renders the not-checked wording and no grade', () => {
    const t = buildTrendFromHistory([cut(1, 0)]);
    const d = { repoLabel: 'o/r', trend: t.trend, scansInWindow: t.scansInWindow, grade: t.lastGrade, score: t.lastScore, gradeNote: t.gradeNote };
    assert.match(buildDigestEmailText(d), /Health grade: +Not checked/);
    assert.match(buildDigestEmailHtml(d), /Not checked/);
    assert.doesNotMatch(buildDigestEmailHtml(d), /Health grade: <\/span>/);
  });
});
