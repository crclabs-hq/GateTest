'use strict';
/**
 * GT-D.14 part C: the --eaa pack. Control pairs run the REAL accessibility
 * module: a page with a real failure maps to a WCAG criterion; a clean page
 * has no finding and still carries the draft statement. Tamper and
 * three-state controls follow.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { spawnSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const AccessibilityModule = require('../src/modules/accessibility');
const { EaaReporter } = require('../src/reporters/eaa-reporter');
const { verifyReport } = require('../src/core/report-provenance');

const KEY = 'e'.repeat(32);
const clone = (o) => JSON.parse(JSON.stringify(o));

const BAD = '<!doctype html><html lang="en"><head><title>t</title></head><body><main><h1>Hi</h1><img src="a.png"></main></body></html>';
const GOOD = '<!doctype html><html lang="en"><head><title>t</title></head><body><main><h1>Hi</h1><img src="a.png" alt="A logo"></main></body></html>';

async function runModule(files) {
  const dir = makeTempDir('gt-eaa-');
  for (const [n, b] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), b);
  const checks = [];
  const result = { checks, addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } };
  await new AccessibilityModule().run(result, { projectRoot: dir });
  // Same shape the runner serializes: a module with findings is 'failed' and its `error` summarises them.
  const failed = checks.filter((c) => !c.passed);
  return { dir, results: [{ module: 'accessibility', status: failed.length ? 'failed' : 'passed', error: failed.length ? `${failed.length} error(s)` : null, checks }] };
}

function pack(dir, results, key = KEY) {
  const prev = process.env.GATETEST_REPORT_SIGNING_KEY;
  if (key) process.env.GATETEST_REPORT_SIGNING_KEY = key; else delete process.env.GATETEST_REPORT_SIGNING_KEY;
  try {
    const runner = new EventEmitter();
    const r = new EaaReporter(runner, { projectRoot: dir, _silent: true, get: (k) => (k === 'reporting.outputDir' ? 'out' : undefined) });
    runner.emit('suite:end', { timestamp: '2026-10-31T00:00:00.000Z', gateStatus: 'FAILED', results });
    return { report: JSON.parse(fs.readFileSync(r.lastPaths.json, 'utf8')), file: r.lastPaths.json };
  } finally { if (prev === undefined) delete process.env.GATETEST_REPORT_SIGNING_KEY; else process.env.GATETEST_REPORT_SIGNING_KEY = prev; }
}

test('control (positive): a missing alt is a finding mapped to WCAG 1.1.1', async () => {
  const { dir, results } = await runModule({ 'index.html': BAD });
  const { report } = pack(dir, results);
  const a = report.accessibility;
  assert.equal(a.status, 'checked');
  const f = a.findings.find((x) => x.rule === 'img-alt');
  assert.ok(f, JSON.stringify(a.findings));
  assert.deepEqual(f.criteria.map((c) => c.id), ['1.1.1']);
  assert.equal(a.criteria.find((c) => c.id === '1.1.1').findings, 1);
  // The module's offline "no URL, live contrast skipped" note is a stated limitation, not a reason to drop the finding.
  assert.ok(a.limitations.some((l) => /live contrast/.test(l)));
});

test('control (negative): a clean page has no finding, still lists criteria and carries the draft statement', async () => {
  const { dir, results } = await runModule({ 'index.html': GOOD });
  const { report } = pack(dir, results);
  assert.equal(report.accessibility.status, 'checked');
  assert.equal(report.accessibility.findings.length, 0);
  assert.ok(report.accessibility.criteria.length > 5);
  assert.equal(report.statement.status, 'DRAFT');
  assert.match(report.statement.notice, /DRAFT for the customer to complete/);
  assert.match(JSON.stringify(report.statement.sections), /\[TO COMPLETE/);
});

test('three-state: module absent, or no HTML to audit, is not_checked with a reason, never empty-green', async () => {
  const none = pack(makeTempDir('gt-eaa-'), [{ module: 'syntax', status: 'passed', checks: [] }]).report;
  assert.equal(none.accessibility.status, 'not_checked');
  assert.match(none.accessibility.reason, /did not run/);
  assert.equal(none.accessibility.criteria.length, 0);
  assert.ok(none.notChecked.length > 0);
  assert.match(none.statement.sections.automatedEvidence, /not produced/);
  const empty = await runModule({ 'README.md': 'x' });
  const e = pack(empty.dir, empty.results).report;
  assert.equal(e.accessibility.status, 'not_checked');
  assert.match(e.accessibility.reason, /No HTML/);
  const skipped = pack(makeTempDir('gt-eaa-'), [{ module: 'accessibility', status: 'skipped', checks: [] }]).report;
  assert.equal(skipped.accessibility.status, 'not_checked');
});

test('the pack lists what it does not cover', async () => {
  const { dir, results } = await runModule({ 'index.html': GOOD });
  const text = pack(dir, results).report.notAssessed.join(' ');
  for (const re of [/Manual testing/, /Assistive-technology testing/, /Non-web content/, /module checks/]) assert.match(text, re);
});

test('the word "compliant" never appears in the pack output', async () => {
  for (const files of [{ 'index.html': BAD }, { 'index.html': GOOD }, { 'a.txt': 'x' }]) {
    const { dir, results } = await runModule(files);
    const { report } = pack(dir, results);
    const { results: _r, ...own } = report; // the module's own messages are its text, not the pack's wording
    assert.doesNotMatch(JSON.stringify(own), /compliant|conformant/i);
  }
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'eaa-evidence.js'), 'utf8');
  assert.doesNotMatch(src.replace(/Never[^\n]*\n/g, ''), /\bcompliant\b/i);
});

test('signed pack verifies with verifyReport and the CLI; unsigned does not', async () => {
  const { dir, results } = await runModule({ 'index.html': BAD });
  const { report, file } = pack(dir, results);
  assert.equal(report.gatetest.kind, 'eaa-evidence');
  assert.equal(verifyReport(report, KEY).ok, true);
  const cli = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'gatetest.js'), 'verify-report', file, '--key', KEY], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stdout + cli.stderr);
  assert.match(cli.stdout, /^VERIFIED/);
  const unsigned = pack(dir, results, null).report;
  assert.ok(unsigned.signature.unsigned);
  assert.equal(verifyReport(unsigned, KEY).ok, false);
});

test('tamper: one edited claim fails verify-report, by field name', async () => {
  const { dir, results } = await runModule({ 'index.html': BAD });
  const { report } = pack(dir, results);
  const edits = {
    accessibility: (p) => { p.accessibility.findings = []; },
    statement: (p) => { p.statement.status = 'FINAL'; },
    notAssessed: (p) => { p.notAssessed.pop(); },
    notChecked: (p) => { p.notChecked.push('x'); },
  };
  for (const [field, edit] of Object.entries(edits)) {
    const p = clone(report);
    edit(p);
    const v = verifyReport(p, KEY);
    assert.equal(v.ok, false, field);
    assert.match(v.reason, new RegExp(`edited after signing: ${field}\\b`));
  }
  const extra = clone(report);
  extra.verdict = 'ok';
  assert.equal(verifyReport(extra, KEY).ok, false);
});

// Contrast controls: 1.4.3 (AA) is evidenced only by a ratio under the AA floor.
const { buildEaaEvidence, buildStatementDraft } = require('../src/core/eaa-evidence');
function contrast(name, d) {
  const results = [{ module: 'accessibility', status: 'failed', error: '1 error(s)', checks: [{ name, passed: false, severity: 'warning', message: 'm', ...d }] }];
  const ev = buildEaaEvidence(results);
  const all = [...ev.criteria, ...ev.beyondAaBaseline];
  return { ids: ev.findings[0].criteria.map((c) => c.id), n143: all.find((c) => c.id === '1.4.3').findings, n146: all.find((c) => c.id === '1.4.6').findings, ev };
}

test('contrast: static 5:1 evidences 1.4.6 only; 1.4.3 has 0 findings', () => {
  const r = contrast('a11y:contrast-static:a.css:1', { contrastRatio: 5 });
  assert.deepEqual(r.ids, ['1.4.6']);
  assert.equal(r.n143, 0);
  assert.equal(r.n146, 1);
});
test('contrast: static 2.5:1 evidences both', () => {
  const r = contrast('a11y:contrast-static:a.css:1', { contrastRatio: 2.5 });
  assert.deepEqual(r.ids, ['1.4.3', '1.4.6']);
  assert.equal(r.n143, 1);
});
test('contrast: static 4:1 (size unknown) is 1.4.6 only', () => {
  assert.deepEqual(contrast('a11y:contrast-static:a.css:1', { contrastRatio: 4 }).ids, ['1.4.6']);
});
test('contrast: live normal-size 4:1 evidences both', () => {
  assert.deepEqual(contrast('a11y:contrast-live:1', { contrastRatio: 4, isLargeText: false }).ids, ['1.4.3', '1.4.6']);
});
test('contrast: live large-size 3.5:1 evidences 1.4.6 only', () => {
  const r = contrast('a11y:contrast-live:1', { contrastRatio: 3.5, isLargeText: true });
  assert.deepEqual(r.ids, ['1.4.6']);
  assert.equal(r.n143, 0);
});
test('contrast: a missing ratio evidences 1.4.6 only', () => {
  assert.deepEqual(contrast('a11y:contrast-static:a.css:1', {}).ids, ['1.4.6']);
});

test('AA baseline and AAA are separate groups; the statement counts AA only and names AAA apart', () => {
  const ev = contrast('a11y:contrast-static:a.css:1', { contrastRatio: 5 }).ev;
  assert.ok(ev.criteria.every((c) => c.level === 'A' || c.level === 'AA'));
  assert.deepEqual(ev.beyondAaBaseline.map((c) => c.id), ['1.4.6', '2.3.3']);
  const text = buildStatementDraft(ev).sections.automatedEvidence;
  assert.match(text, new RegExp(`${ev.criteria.length} WCAG 2\\.1 A/AA criteria`));
  assert.match(text, /AAA criteria 1\.4\.6, 2\.3\.3/);
});
