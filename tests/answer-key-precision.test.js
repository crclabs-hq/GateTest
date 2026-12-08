'use strict';

// scripts/answer-key-precision.js (ADR-034 stage 1): the label mapping and the
// scoring maths, on a tiny checked-in key with 3 TP, 2 TN, 1 FP, 1 FN (plus
// one CWE no rule maps to, which must read "not checked", never zero recall).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const S = require('../scripts/lib/answer-key-scoring');
const { findingsFromReport, scoreOne, parseArgs, formatResultsJson } = require('../scripts/answer-key-precision');
const { wilsonLowerBound, reconciledLowerBound } = require('../src/core/rule-standing');
const { analyzeJsTaint } = require('../src/core/cfg-taint');
const { TYPESCRIPT_MISSING_REASON } = require('../src/core/typescript-parser');
const CrossFileTaintModule = require('../src/modules/cross-file-taint');
const { workflowPath } = require('../scripts/ops/workflow-dir');

const FIX = path.join(__dirname, 'fixtures', 'answer-key-mini');
const KEYS = path.join(__dirname, '..', 'reliability-corpus', 'answer-keys');
const readJson = (f) => JSON.parse(fs.readFileSync(f, 'utf8'));
const ds = { testDir: 'testcode', extension: '.java' };
const map = readJson(path.join(FIX, 'map.json'));
const findings = readJson(path.join(FIX, 'findings.json'));
const load = () => S.parseBenchmarkCsv(fs.readFileSync(path.join(FIX, 'expectedresults-mini.csv'), 'utf8'), ds);

describe('answer-key label mapping', () => {
  it('reads the Benchmark CSV: comments skipped, CWE and verdict taken from the row', () => {
    const { items, bad } = load();
    assert.equal(bad.length, 0);
    assert.equal(items.length, 8);
    assert.deepEqual(items[0], { id: 'BenchmarkTest00001', file: 'testcode/BenchmarkTest00001.java', category: 'sqli', cwe: '89', vulnerable: true });
    assert.equal(items[3].vulnerable, false);
  });

  it('reports a malformed row instead of dropping it silently', () => {
    const { items, bad } = S.parseBenchmarkCsv('a,b,maybe,89\nT1,sqli,true,89\n', ds);
    assert.equal(items.length, 1);
    assert.equal(bad.length, 1);
  });

  it('Juice Shop: the _correct file is safe, the others are still vulnerable, unmapped challenges are counted', () => {
    const { items, excluded } = S.juiceShopItems(
      ['dbSchemaChallenge_1.ts', 'dbSchemaChallenge_2_correct.ts', 'dbSchemaChallenge.info.yml', 'scoreBoardChallenge_1.ts'],
      { dbSchemaChallenge: '89' }, { testDir: 'data/static/codefixes' });
    assert.deepEqual(items.map((i) => [i.id, i.vulnerable]), [['dbSchemaChallenge_1', true], ['dbSchemaChallenge_2_correct', false]]);
    assert.deepEqual(excluded, { scoreBoardChallenge: 1 });
    assert.equal(S.relativeTo(items, 'data/static/codefixes')[0].file, 'dbSchemaChallenge_1.ts');
  });

  it('rule entries: exact id or trailing-star prefix; descendants of a CWE share its rules', () => {
    assert.equal(S.entryMatches('cookie-sec:*', 'cookie-sec:js-secure-false'), true);
    assert.equal(S.entryMatches('java:sql-concat', 'java:sql-concat-x'), false);
    assert.deepEqual([...S.cweScope('74', { 89: '74', 79: '74', 5: '89' })].sort(), ['5', '74', '79', '89']);
  });
});

describe('answer-key scoring maths (3 TP, 2 TN, 1 FP, 1 FN)', () => {
  const { items } = load();
  const out = S.scoreDataset(items, findings, map);

  it('counts TP/FP/FN/TN per rule', () => {
    const r = out.rules.find((x) => x.rule === 'java:sql-concat');
    assert.deepEqual([r.tp, r.fp, r.fn, r.tn], [3, 1, 1, 2]);
    assert.equal(r.precision, 0.75);
    assert.equal(r.recall, 0.75);
    assert.deepEqual(r.examples, { fp: ['testcode/BenchmarkTest00006.java'], fn: ['testcode/BenchmarkTest00007.java'] });
  });

  it('the precision lower bound is the reconciled bound that rule standing uses', () => {
    const r = out.rules.find((x) => x.rule === 'java:sql-concat');
    assert.equal(r.precisionLowerBound, Math.round(reconciledLowerBound(3, 4) * 10000) / 10000);
    assert.ok(r.precisionLowerBound <= Math.round(wilsonLowerBound(3, 4) * 10000) / 10000);
    assert.ok(r.precisionLowerBound < r.precision);
  });

  it('a rule that never fired has no precision, not a precision of zero or one', () => {
    const quiet = S.scoreDataset(items, [], map).rules[0];
    assert.equal(quiet.precision, null);
    assert.equal(quiet.precisionLowerBound, null);
    assert.equal(quiet.recall, 0);
  });

  it('a CWE with no mapped rule is not checked, and the totals say how many items that left out', () => {
    const cwe = out.cwes.find((c) => c.cwe === '328');
    assert.equal(cwe.status, 'not checked');
    assert.match(cwe.reason, /no GateTest rule maps to CWE-328/);
    const t = S.totals(out.cwes);
    assert.equal(t.notCheckedItems, 1);
    assert.equal(t.notCheckedVulnerable, 1);
    assert.deepEqual([t.tp, t.fp, t.fn, t.tn], [3, 1, 1, 2]);
  });

  it('a finding of a rule not mapped to the item CWE is unlabelled: neither TP nor FP', () => {
    assert.deepEqual(out.unlabelled, { 'java:sysout': 1 });
  });

  it('a rule outside the key language scope is not scored there', () => {
    const scoped = S.scoreDataset(items, findings, { ...map, cweRules: { 89: ['java:sql-concat', 'python:sql-concat'] } }, ['java:']);
    assert.deepEqual(scoped.rules.map((r) => r.rule), ['java:sql-concat']);
  });

  it('control pair: the positive control must fire, the quiet control must stay quiet', () => {
    const ok = S.checkControls({ positive: [{ file: 'testcode/BenchmarkTest00001.java', rule: 'java:sql-concat' }], quiet: [{ file: 'testcode/BenchmarkTest00005.java', rule: 'java:sql-concat' }] }, findings);
    assert.ok(ok.every((c) => c.ok));
    const bad = S.checkControls({ positive: [{ file: 'testcode/BenchmarkTest00007.java', rule: 'java:sql-concat' }], quiet: [{ file: 'testcode/BenchmarkTest00006.java', rule: 'java:sql-concat' }] }, findings);
    assert.deepEqual(bad.map((c) => c.ok), [false, false]);
  });
});

describe('answer-key runner: three states', () => {
  const dsDef = { id: 'mini', title: 'mini', kind: 'owasp-benchmark', url: 'x', sha: 'a'.repeat(40), license: 'GPL-2.0', labelFile: 'expectedresults-mini.csv', testDir: 'testcode', extension: '.java', scanRoot: '.', modules: ['java'], controls: { reach: [{ file: 'testcode/BenchmarkTest00004.java', rule: 'java:sysout' }] } };
  const ensure = () => ({ dir: FIX, reused: true });

  it('scores a fetched, scanned key', () => {
    const d = scoreOne(dsDef, map, { ensure, scan: () => ({ findings, modules: [] }) });
    assert.equal(d.status, 'scored');
    assert.equal(d.trusted, true);
    assert.equal(d.totals.tp, 3);
  });

  it('a failed reach control makes the numbers untrusted', () => {
    const d = scoreOne(dsDef, map, { ensure, scan: () => ({ findings: [], modules: [] }) });
    assert.equal(d.status, 'scored-untrusted');
  });

  it('a fetch failure is NOT CHECKED with its reason, never a score', () => {
    const d = scoreOne(dsDef, map, { ensure: () => { throw new Error('checksum mismatch for LICENSE'); }, scan: () => { throw new Error('must not run'); } });
    assert.equal(d.status, 'not checked');
    assert.match(d.reason, /checksum mismatch/);
  });

  it('a scan failure is NOT CHECKED with its reason', () => {
    const d = scoreOne(dsDef, map, { ensure, scan: () => { throw new Error('the scan wrote no report'); } });
    assert.equal(d.status, 'not checked');
  });

  it('reads findings from a report: failed checks with a file only, relative to the scan root', () => {
    const report = { results: [{ checks: [
      { name: 'java:sql-concat:src/A.java:3', file: '/p/src/A.java', passed: false },
      { name: 'java:sysout:src/A.java:4', file: 'src/A.java', passed: true },
      { name: 'security:sql-injection-scan', file: null, passed: false },
    ] }] };
    assert.deepEqual(findingsFromReport(report, '/p'), [{ file: 'src/A.java', rule: 'java:sql-concat' }]);
  });

  it('--write-verdicts is refused, not silently ignored', () => {
    assert.throws(() => parseArgs(['--write-verdicts']), /reserved and not implemented/);
  });

  it('formatResultsJson round-trips identically and keeps one line per CWE/rule entry', () => {
    const sample = {
      schema: 1,
      date: '2026-11-25',
      datasets: [{
        id: 'mini',
        controls: [{ kind: 'reach', ok: true }],
        cwes: [{ cwe: '89', tp: 3, fp: 1 }, { cwe: '79', tp: 0, fp: 0 }],
        rules: [{ rule: 'java:sql-concat', tp: 3, fp: 1 }],
      }],
    };
    const text = formatResultsJson(sample);
    assert.deepEqual(JSON.parse(text), sample);
    assert.ok(text.split('\n').length < 25);
  });
});

describe('answer-key manifests (the one definition)', () => {
  const manifest = readJson(path.join(KEYS, 'datasets.json'));
  const real = readJson(path.join(KEYS, 'map.json'));

  it('every dataset is pinned by a full commit SHA, sha256 file checksums and a licence line', () => {
    assert.ok(manifest.datasets.length >= 3);
    for (const d of manifest.datasets) {
      assert.match(d.sha, /^[0-9a-f]{40}$/, d.id);
      assert.ok(d.license && d.licenseMatch && d.licenseNote, d.id);
      assert.ok(d.files.LICENSE, `${d.id} pins its LICENSE`);
      for (const sum of Object.values(d.files)) assert.match(sum, /^[0-9a-f]{64}$/, d.id);
      assert.ok(d.files[d.labelFile], `${d.id} pins its label file`);
      assert.ok(d.controls && d.controls.reach && d.controls.reach.length, `${d.id} has a reach control`);
      assert.ok(d.ruleScope && d.ruleScope.length, `${d.id} names its rule scope`);
    }
  });

  it('the mapping is well formed: numeric CWEs, rule ids shaped module:rule, parents resolve', () => {
    for (const [cwe, rules] of Object.entries(real.cweRules)) {
      assert.match(cwe, /^\d+$/);
      for (const r of rules) assert.match(r, /^[A-Za-z-]+(?::\S|$)/, r); // a bare id is a module whose one rule carries its name (`secrets`)
    }
    for (const [child, parent] of Object.entries(real.cweParents)) assert.ok(real.cweNames[child] && real.cweNames[parent], `${child}->${parent}`);
    for (const cwe of Object.values(real.juiceShopChallengeCwe).filter((v) => /^\d+$/.test(v))) assert.ok(real.cweNames[cwe], `CWE-${cwe} has a name`);
  });

  it('Java and Python datasets exclude JS/TS-only crossFileTaint while JS/TS datasets retain it (control pair)', () => {
    const byId = Object.fromEntries(manifest.datasets.map((d) => [d.id, d]));
    const nonJsConfigs = [
      ['owasp-benchmark-java', byId['owasp-benchmark-java']],
      ['owasp-benchmark-python', byId['owasp-benchmark-python']],
      ['realvuln-v3.languages.java', byId['realvuln-v3'].languages.java],
      ['realvuln-v3.languages.python', byId['realvuln-v3'].languages.python],
    ];
    for (const [label, cfg] of nonJsConfigs) {
      assert.ok(!cfg.modules.includes('crossFileTaint'), `${label} must not include JS/TS-only crossFileTaint`);
      assert.ok(!cfg.ruleScope.includes('cross-file-taint:'), `${label} ruleScope must not include cross-file-taint:`);
      assert.ok(!cfg.ruleScope.includes('taint:'), `${label} ruleScope must not include taint:`);
    }
    const jsConfigs = [
      ['juice-shop-codefixes', byId['juice-shop-codefixes']],
      ['realvuln-v3.languages.typescript', byId['realvuln-v3'].languages.typescript],
      ['realvuln-v3.languages.javascript', byId['realvuln-v3'].languages.javascript],
    ];
    for (const [label, cfg] of jsConfigs) {
      assert.ok(cfg.modules.includes('crossFileTaint'), `${label} must retain crossFileTaint`);
      assert.ok(cfg.ruleScope.includes('cross-file-taint:'), `${label} ruleScope must retain cross-file-taint:`);
      assert.ok(cfg.ruleScope.includes('taint:'), `${label} ruleScope must retain taint:`);
    }
  });
});

describe('answer-keys nightly workflow & crossFileTaint honesty controls', () => {
  const ROOT = path.resolve(__dirname, '..');

  it('answer-keys.yml provisions pinned typescript in an isolated prefix and sets NODE_PATH', () => {
    const wf = fs.readFileSync(workflowPath(ROOT, 'answer-keys.yml'), 'utf8');
    const live = wf.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
    const webPkg = readJson(path.join(ROOT, 'website', 'package.json'));
    assert.match(webPkg.dependencies.typescript, /^\d+\.\d+\.\d+$/, 'website/package.json pins exact typescript version');
    assert.match(live, /website\/package\.json['"]\)\.dependencies\.typescript/, 'reads pinned typescript version from website/package.json');
    assert.match(live, /npm install --prefix \.gatetest-answer-keys\/ts-peer --no-save --package-lock=false --ignore-scripts --no-audit --no-fund "typescript@\$\{TS_VER\}"/, 'installs pinned typescript safely into isolated prefix');
    assert.match(live, /export NODE_PATH="\$PWD\/\.gatetest-answer-keys\/ts-peer\/node_modules\$\{NODE_PATH:\+:\$NODE_PATH\}"/, 'exposes provisioned typescript peer to answer-key-precision.js');
    assert.match(live, /require\.resolve\('typescript'\)/, 'verifies typescript resolves during install step');
    assert.match(live, /rm -rf "\$GATETEST_ANSWER_KEY_DIR" \.gatetest-answer-keys\/ts-peer/, 'cleans up scratch ts-peer prefix after scoring');
  });

  it('honesty control pair: crossFileTaint still flags not_checked_minified on minified JS and TYPESCRIPT_MISSING_REASON without typescript', async () => {
    // 1. Minified JS still reports not_checked_minified (positive) while normal JS parses cleanly (quiet).
    const minified = `/*! jQuery */\n${'function f(el){el.innerHTML=window.location.search;}'.repeat(40)}\n`;
    const minRes = analyzeJsTaint(minified, 'vendor/jquery.min.js');
    assert.equal(minRes.status, 'not_checked_minified');
    const cleanRes = analyzeJsTaint('function ok(x) { return x + 1; }\nmodule.exports = { ok };\n', 'src/ok.js');
    assert.equal(cleanRes.status, 'analyzed');

    // End-to-end module check: CrossFileTaintModule still emits a notChecked check on a minified bundle.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ak-min-'));
    try {
      fs.writeFileSync(path.join(tmp, 'jquery.min.js'), minified, 'utf8');
      const checks = [];
      const result = { addCheck: (name, passed, meta = {}) => checks.push({ name, passed, ...meta }) };
      await new CrossFileTaintModule().run(result, { projectRoot: tmp, getModuleConfig: () => ({}), get: () => null });
      const ncCheck = checks.find((c) => c.name === 'cross-file-taint:not-checked');
      assert.ok(ncCheck && ncCheck.notChecked === true, 'module must record notChecked check for minified JS');
      assert.equal(ncCheck.status, 'not_checked_minified');
      assert.match(String(ncCheck.message), /not_checked_minified/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }

    // 2. Without typescript resolvable, analyzeJsTaint on .ts still returns parser_unavailable + TYPESCRIPT_MISSING_REASON.
    const probe = [
      "const M = require('module'); const orig = M._resolveFilename;",
      "M._resolveFilename = function (req, ...rest) { if (req === 'typescript') { const e = new Error('missing'); e.code = 'MODULE_NOT_FOUND'; throw e; } return orig.call(this, req, ...rest); };",
      `const { analyzeJsTaint } = require(${JSON.stringify(path.join(ROOT, 'src', 'core', 'cfg-taint'))});`,
      "const res = analyzeJsTaint('export function f(x: string): string { return x; }\\n', 'src/sample.ts');",
      'process.stdout.write(JSON.stringify({ status: res.status, error: res.error }));',
    ].join('\n');
    const run = spawnSync(process.execPath, ['-e', probe], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
    assert.equal(run.status, 0, run.stderr);
    const tsOut = JSON.parse(run.stdout);
    assert.equal(tsOut.status, 'parser_unavailable');
    assert.equal(tsOut.error, TYPESCRIPT_MISSING_REASON);
  });
});
