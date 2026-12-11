'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { buildEuReadiness, renderEuReadinessMarkdown, STATES } = require('../src/core/eu-readiness');
const { buildEuReadinessEvidence } = require('../src/core/compliance-evidence');
const { ITEMS } = require('../src/core/eu-readiness-catalog');

const FIX = path.join(__dirname, 'fixtures', 'eu-readiness');
const chk = (name, severity, extra = {}) => ({ name, passed: false, severity, confidence: 1, ...extra });
const ran = (module, checks = []) => ({ module, status: 'passed', checks });
const ALL = [...new Set(ITEMS.flatMap((i) => i.modules))];
const cleanSummary = () => ({ results: ALL.map((m) => ran(m)) });
const REC = { id: 'V-1', detectedAt: '2026-01-01T00:00:00Z', earlyWarning24hAt: '2026-01-01T10:00:00Z', notification72hAt: '2026-01-02T10:00:00Z', patchVersion: '1.0.1', remediationSummary: 'bumped dependency' };
const byId = (rep) => Object.fromEntries(Object.values(rep.scorecards).flatMap((s) => s.items).map((i) => [i.id, i]));

test('every item cites an article or annex and both frameworks are present', () => {
  const rep = buildEuReadiness(cleanSummary(), { projectRoot: path.join(FIX, 'bad') });
  assert.deepStrictEqual(Object.keys(rep.scorecards).sort(), ['eu-ai-act', 'eu-cra']);
  for (const sc of Object.values(rep.scorecards)) {
    assert.ok(sc.items.length > 0);
    for (const i of sc.items) {
      assert.match(i.cite, /Art\.|Annex/);
      assert.ok(STATES.includes(i.state));
    }
  }
  assert.match(rep.notice, /not legal advice/);
  assert.match(renderEuReadinessMarkdown(rep), /Regulation \(EU\) 2024\/2847/);
});

test('committed secret + no SBOM: items are BLOCKED / NOT CHECKED with finding ids', () => {
  const s = cleanSummary();
  s.results = s.results.map((r) => (r.module === 'secrets' ? ran('secrets', [chk('aws-key', 'error', { file: 'app.js', line: 3 })]) : r));
  const items = byId(buildEuReadiness(s, { projectRoot: path.join(FIX, 'bad') }));
  assert.strictEqual(items['CRA-I.I.2e'].state, 'BLOCKED');
  assert.deepStrictEqual(items['CRA-I.I.2e'].evidence.findings.map((f) => f.id), ['secrets:aws-key']);
  assert.strictEqual(items['AIA-10'].state, 'BLOCKED');
  assert.strictEqual(items['CRA-I.II.1'].state, 'NOT CHECKED');
  assert.match(items['CRA-I.II.1'].reasons[0], /no sbom artifact/);
});

test('zero PASSED without evidence: nothing ran and no artifacts -> no item passes', () => {
  for (const rep of [buildEuReadiness({ results: [] }, { projectRoot: path.join(FIX, 'bad') }), buildEuReadiness(null, {})]) {
    for (const i of Object.values(byId(rep))) assert.notStrictEqual(i.state, 'PASSED', i.id);
  }
});

test('control: full evidence passes every item', () => {
  const items = byId(buildEuReadiness(cleanSummary(), { projectRoot: path.join(FIX, 'good'), craLogOptions: { records: [REC] } }));
  for (const i of Object.values(items)) assert.strictEqual(i.state, 'PASSED', `${i.id}: ${i.reasons}`);
});

test('CRA-14 stays NOT CHECKED without records even when contact exists', () => {
  const items = byId(buildEuReadiness(cleanSummary(), { projectRoot: path.join(FIX, 'good-no-records') }));
  assert.strictEqual(items['CRA-I.II.5-6'].state, 'PASSED');
  assert.strictEqual(items['CRA-14'].state, 'NOT CHECKED');
});

test('soft finding is ADVISORY, partially-run module set is NOT CHECKED', () => {
  const s = { results: [ran('dockerfile', [chk('root-user', 'warning')])] };
  const items = byId(buildEuReadiness(s, { projectRoot: path.join(FIX, 'good') }));
  assert.strictEqual(items['CRA-I.I.2b'].state, 'NOT CHECKED');
  const s2 = { results: ['dockerfile', 'kubernetes', 'terraform', 'webHeaders', 'cookieSecurity'].map((m) => ran(m, m === 'dockerfile' ? [chk('root-user', 'warning')] : [])) };
  assert.strictEqual(byId(buildEuReadiness(s2, { projectRoot: path.join(FIX, 'good') }))['CRA-I.I.2b'].state, 'ADVISORY');
});

test('invalid SBOM is BLOCKED, exposed via compliance-evidence', () => {
  const rep = buildEuReadinessEvidence(cleanSummary(), { projectRoot: path.join(FIX, 'bad-sbom') });
  assert.strictEqual(byId(rep)['CRA-I.II.1'].state, 'BLOCKED');
});

test('CLI: eu-readiness prints cited scorecards; missing report is NOT CHECKED; bad explicit report exits 2', () => {
  const { runEuReadinessCommand } = require('../src/core/eu-readiness');
  const out = []; const err = [];
  const io = { log: (m) => out.push(m), error: (m) => err.push(m) };
  assert.strictEqual(runEuReadinessCommand([path.join(FIX, 'good'), '--json'], io), 0);
  const rep = JSON.parse(out[0]);
  assert.match(rep.notice, /not legal advice/);
  assert.match(rep.notice, /No scan report was found/);
  const scanFed = new Set(ITEMS.filter((i) => i.modules.length).map((i) => i.id));
  assert.ok(scanFed.size > 0);
  for (const i of Object.values(byId(rep))) if (scanFed.has(i.id)) assert.notStrictEqual(i.state, 'PASSED', `${i.id}: scan-fed items must not pass without a report`);
  assert.strictEqual(byId(rep)['CRA-I.II.1'].state, 'PASSED'); // control: artifact evidence alone still passes
  assert.strictEqual(runEuReadinessCommand(['--report', path.join(FIX, 'nope.json')], io), 2);
  assert.match(err[0], /file not found/);
});
