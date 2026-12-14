'use strict';

/**
 * Control pairs for the audit-pack roll-ups and parser honesty (measured 2026-11-29 on main at 2291a4075):
 * a roll-up pointed at a synthetic `compliance-readiness.json:1` that is in no repository, claimed a SOC 2 gap built from
 * findings with no true positives, and a missing parser could read as a pass.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { buildSovereignSarif } = require('../src/core/sovereign-sarif');
const { validateSarif210 } = require('../src/core/sarif-validator');
const { renderReport, buildRollup, excludeSoc2, isSoc2Framework, splitRollups } = require('../src/core/report-renderer');

const ROOT = path.resolve(__dirname, '..');
const AUDIT_BIN = path.join(ROOT, 'scripts', 'lib', 'first-party-audit-cli.js');
const advisory = { decision: { effect: 'warn' }, standing: 'advisory' };
const blocking = { decision: { effect: 'block' }, standing: 'blocking' };

describe('buildRollup: no location, no stronger than its inputs, nothing from nothing', () => {
  const fields = { ruleId: 'compliance-framework-gap', prover: 'p', message: 'ISO27001 gap: A.8.8' };

  it('a roll-up of nothing is not a finding', () => {
    assert.equal(buildRollup(fields, []), null);
    assert.equal(buildRollup(fields, undefined), null);
  });

  it('carries no file and no line, is advisory, and records what it was derived from', () => {
    const r = buildRollup(fields, [advisory, advisory]);
    assert.equal('file' in r, false);
    assert.equal('line' in r, false);
    assert.equal(r.rollup, true);
    assert.equal(r.decision.effect, 'warn');
    assert.equal(r.standing, 'advisory');
    assert.deepEqual(r.derivedFrom, { total: 2, blocking: 0, advisory: 2 });
  });

  it('control: a roll-up over a blocking input counts it, but is still advisory itself (it never blocks on its own)', () => {
    const r = buildRollup(fields, [blocking, advisory]);
    assert.deepEqual(r.derivedFrom, { total: 2, blocking: 1, advisory: 1 });
    assert.equal(r.decision.effect, 'warn');
  });

  it('splitRollups separates located findings from roll-ups', () => {
    const r = buildRollup(fields, [advisory]);
    const s = splitRollups([{ ruleId: 'x', file: 'a.js' }, r]);
    assert.equal(s.findings.length, 1);
    assert.equal(s.rollups.length, 1);
  });
});

describe('SOC 2 is never mapped: only a SOC 2 pack may mention it, and none is', () => {
  it('excludeSoc2 drops SOC2 by id or name and keeps every other framework', () => {
    const fws = [{ id: 'SOC2', name: 'SOC 2 Type II' }, { id: 'ISO27001', name: 'ISO/IEC 27001' }, { id: 'HIPAA', name: 'HIPAA' }];
    assert.deepEqual(excludeSoc2(fws).map((f) => f.id), ['ISO27001', 'HIPAA']);
    assert.equal(isSoc2Framework({ id: 'soc-2' }), true);
    assert.equal(isSoc2Framework({ id: 'ISO27001' }), false);
    assert.deepEqual(excludeSoc2(undefined), []);
  });
});

describe('audit run: a roll-up never becomes a located SARIF result', () => {
  const rollup = buildRollup({ ruleId: 'compliance-framework-gap', prover: 'p', message: 'ISO27001 gap' }, [advisory]);
  const report = {
    verdict: 'ADVISORY', findings: [{ ruleId: 'r1', file: 'src/a.js', line: 3, message: 'm', decision: { effect: 'warn' }, severity: 'warning' }],
    rollups: [rollup], notChecked: [],
  };

  it('SARIF: one located result for the finding, the roll-up rides in run properties, and no synthetic uri exists', () => {
    const sarif = buildSovereignSarif(report);
    assert.equal(validateSarif210(sarif).ok, true);
    const run = sarif.runs[0];
    assert.equal(run.results.length, 1);
    assert.equal(run.results[0].locations[0].physicalLocation.artifactLocation.uri, 'src/a.js');
    assert.equal(run.properties.rollups.length, 1);
    assert.equal(run.properties.rollups[0].ruleId, 'compliance-framework-gap');
    assert.doesNotMatch(JSON.stringify(sarif), /compliance-readiness\.json|compliance-framework-matrix\.json|board-brief\.json/);
  });

  it('control: with no roll-ups the run properties carry none (nothing invented)', () => {
    assert.equal('rollups' in buildSovereignSarif({ verdict: 'PASSED', findings: [], notChecked: [] }).runs[0].properties, false);
  });

  it('the md and json renderings list the roll-up as run-level and keep it out of the finding counts', () => {
    const md = renderReport(report, { format: 'md', audience: 'auditor' });
    assert.match(md, /Run-level Roll-ups/);
    const json = JSON.parse(renderReport(report, { format: 'json' }));
    assert.equal(json.summary.totalFindings, 1);
    assert.equal(json.rollups.length, 1);
  });
});

describe('gatetest-audit: a pack that sends a located or empty roll-up cannot smuggle it into results', () => {
  it('CLI end to end: polyglot pack on a repo with findings emits rollups with no file, never SOC 2, never at compliance-readiness.json', (t) => {
    const dir = makeTempDir('gt-rollup-cli-');
    t.after(() => removeTempDir(dir));
    fs.writeFileSync(path.join(dir, 'app.py'), "import os\nimport flask\napp = flask.Flask('x')\n@app.route('/r')\ndef r():\n    os.system('ping ' + flask.request.args['h'])\n    return 'ok'\n");
    const out = path.join(dir, 'out');
    const cli = spawnSync(process.execPath, [AUDIT_BIN, dir, '--profile=polyglot-appsec', '--format=json,sarif', `--out-dir=${out}`], { encoding: 'utf8' });
    assert.ok([0, 1, 2].includes(cli.status), cli.stderr);
    const sarif = JSON.parse(fs.readFileSync(path.join(out, 'report.sarif.json'), 'utf8'));
    const text = JSON.stringify(sarif);
    assert.doesNotMatch(text, /compliance-readiness\.json/);
    assert.doesNotMatch(text, /SOC ?2/i);
    for (const res of sarif.runs[0].results) assert.ok(fs.existsSync(path.join(dir, res.locations[0].physicalLocation.artifactLocation.uri)), `${res.locations[0].physicalLocation.artifactLocation.uri} is not in the repository`);
    const json = JSON.parse(fs.readFileSync(path.join(out, 'report.json'), 'utf8'));
    assert.ok((json.rollups || []).length >= 1, 'positive control: this repo has a finding, so roll-ups exist');
    assert.match(json.rollups[0].message, /^Advisory roll-up of 1 finding\(s\) \(all advisory, none proven\)/);
    for (const r of json.rollups || []) {
      assert.equal('file' in r, false);
      assert.equal(r.decision.effect, 'warn');
    }
  });
});

describe('a missing parser is NOT CHECKED, never PASSED', () => {
  const polyglot = require('../packs/polyglot-appsec');
  const files = [{ relPath: 'src/index.ts', ext: '.ts', content: 'export const x = 1;\n' }];
  const run = (analyzeJsCfgTaint) => polyglot.run({ targetDir: '/x', collectRepoFiles: () => files, loadOptionalCore: () => null, analyzeJsCfgTaint });

  it('polyglot-appsec: parser_unavailable on a .ts file reports NOT CHECKED naming the file and the reason', () => {
    const res = run(() => ({ status: 'parser_unavailable', findings: [] }));
    assert.equal(res.verdict, 'NOT CHECKED');
    assert.ok(res.notChecked.some((n) => n.path === 'src/index.ts' && /parser_unavailable/.test(n.reason)));
  });

  it('control: the same file with a working parser and no findings is PASSED', () => {
    const res = run(() => ({ status: 'analyzed', findings: [] }));
    assert.equal(res.verdict, 'PASSED');
    assert.equal(res.notChecked.length, 0);
  });
});
