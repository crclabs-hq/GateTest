'use strict';
/** GT-F.323 unit + control-pair tests for Answer-Key Recall on /precision. */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const os = require('node:os'); const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { ANSWER_KEY_METHOD_NOTE, buildAnswerKeyRecallData, loadAnswerKeyRecall, auditAnswerKeyRecallHonesty } = require('../src/core/public-precision-page-data');
const { resolveAnswerKeyRecall } = require('../website/app/lib/public-precision-page-data');
const { RULES, scanSource, scanPrecisionCopy } = require('../src/core/precision-copy-guard');

const ROOT = path.resolve(__dirname, '..');
const REAL_KEYS_DIR = path.join(ROOT, 'reliability-corpus', 'answer-keys');
const COMMITTED_JSON = path.join(ROOT, 'website', 'app', 'data', 'answer-key-recall.json');
const PRECISION_PAGE = path.join(ROOT, 'website', 'app', 'precision', 'page.tsx');
const RECALL_COMPONENT = path.join(ROOT, 'website', 'app', 'precision', 'AnswerKeyRecall.tsx');
const GUARD_CLI = path.join(ROOT, 'scripts', 'ops', 'check-precision-copy.js');
const withTempDir = (fn) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f323-recall-')); try { return fn(d); } finally { fs.rmSync(d, { recursive: true, force: true }); } };

describe('GT-F.323 answer-key recall data & real-corpus loading', () => {
  it('loads real reliability-corpus/answer-keys/ including 0 of 1415 Java, Python, Juice Shop, and RealVuln', () => {
    const data = loadAnswerKeyRecall(REAL_KEYS_DIR);
    assert.equal(data.status, 'PASSED');
    assert.equal(data.methodNote, ANSWER_KEY_METHOD_NOTE);
    assert.match(data.methodNote, /ADR-034/);
    assert.equal(data.datasets.filter((d) => d.status === 'scored').length, 4);
    assert.equal(data.datasets.length, 7);
    assert.deepEqual([data.totals.datasetsTotal, data.totals.datasetsScored, data.totals.datasetsNotChecked], [7, 4, 3]);
    assert.equal(auditAnswerKeyRecallHonesty(data).status, 'PASSED');

    for (const id of ['codeql-query-tests-mit', 'openssf-cve-benchmark', 'ghsa-osv-cleanvul']) {
      const stage2 = data.datasets.find((d) => d.id === id);
      assert.ok(stage2, `Stage 2 dataset "${id}" must be present`);
      assert.deepEqual([stage2.status, stage2.trusted, stage2.caught], ['NOT CHECKED', false, null]);
    }

    const java = data.datasets.find((d) => d.id === 'owasp-benchmark-java');
    assert.deepEqual(
      [java.language, java.date, java.engineVersion, java.caught, java.totalVulnerable, java.scoredVulnerable, java.notCheckedVulnerable, java.scoredRecall],
      ['Java', '2026-11-25', '1.64.0', 0, 1415, 1203, 212, 0],
    );
    const rv = data.datasets.find((d) => d.id === 'realvuln-v3');
    assert.deepEqual([rv.date, rv.caught, rv.scoredVulnerable, rv.notCheckedVulnerable, rv.totalVulnerable], ['2026-11-29', 88, 516, 881, 1397]);

    const rvOnly = buildAnswerKeyRecallData(JSON.parse(fs.readFileSync(path.join(REAL_KEYS_DIR, 'results-2026-11-29.json'), 'utf8')));
    assert.deepEqual([rvOnly.status, rvOnly.datasets[0].id], ['PASSED', 'realvuln-v3']);
    assert.ok(data.classes.some((c) => c.status === 'scored' && c.recall === 0), 'zero-recall scored CWEs must remain visible');
    assert.ok(data.classes.some((c) => c.status === 'NOT CHECKED' && c.notCheckedVulnerable > 0), 'unmapped NOT CHECKED CWEs must remain visible');
  });

  it('committed website/app/data/answer-key-recall.json matches live reliability-corpus/answer-keys/ with zero drift', () => {
    const committed = JSON.parse(fs.readFileSync(COMMITTED_JSON, 'utf8'));
    assert.deepEqual(committed, loadAnswerKeyRecall(REAL_KEYS_DIR));
    const view = resolveAnswerKeyRecall(committed);
    assert.deepEqual([view.verified, view.status, view.generatedDate, view.datasets.find((d) => d.id === 'owasp-benchmark-java').totalVulnerable], [true, 'PASSED', '2026-11-29', 1415]);
  });

  it('supersedes older dates per dataset and renders unrun/untrusted datasets as explicit NOT CHECKED rows', () => {
    const older = {
      date: '2026-11-25', generatedAt: '2026-11-25T07:00:00Z', engine: '1.64.0', caveat: 'Older caveat',
      datasets: [
        { id: 'owasp-benchmark-java', title: 'OWASP Java', status: 'scored', trusted: true, vulnerableItems: 1415, totals: { tp: 0, fn: 1203, fp: 0, notCheckedVulnerable: 212 }, cwes: [] },
        { id: 'untrusted-bench', title: 'Untrusted', status: 'scored-untrusted', trusted: false, totals: { tp: 5, fn: 5, fp: 0, notCheckedVulnerable: 0 }, cwes: [] },
        { id: 'missing-trusted', title: 'Missing Trusted', status: 'scored', totals: { tp: 10, fn: 0, fp: 0, notCheckedVulnerable: 0 }, cwes: [] },
      ],
    };
    const newer = {
      date: '2026-12-12', generatedAt: '2026-12-12T08:00:00Z', engine: '1.65.0', caveat: 'Newest caveat',
      datasets: [{ id: 'owasp-benchmark-java', title: 'OWASP Java', status: 'scored', trusted: true, vulnerableItems: 1415, totals: { tp: 120, fn: 1083, fp: 3, notCheckedVulnerable: 212 }, cwes: [] }],
    };
    const manifest = { datasets: [{ id: 'owasp-benchmark-java', extension: '.java' }, { id: 'go-bench', title: 'Go Bench', extension: '.go' }] };
    const out = buildAnswerKeyRecallData([newer, older], { datasetsManifest: manifest });
    assert.deepEqual([out.status, out.caveat], ['PASSED', 'Newest caveat']);
    const java = out.datasets.find((d) => d.id === 'owasp-benchmark-java');
    assert.deepEqual([java.date, java.caught], ['2026-12-12', 120]);
    assert.equal(out.datasets.find((d) => d.id === 'untrusted-bench').status, 'NOT CHECKED');
    assert.equal(out.datasets.find((d) => d.id === 'missing-trusted').status, 'NOT CHECKED');
    assert.deepEqual([out.datasets.find((d) => d.id === 'go-bench').status, out.datasets.find((d) => d.id === 'go-bench').caught], ['NOT CHECKED', null]);
  });

  it('fails closed to NOT CHECKED on missing/empty/corrupt inputs and BLOCKED on dishonest payloads', () => {
    assert.equal(loadAnswerKeyRecall(path.join(os.tmpdir(), `missing-${Date.now()}`)).status, 'NOT CHECKED');
    withTempDir((dir) => {
      assert.equal(loadAnswerKeyRecall(dir).status, 'NOT CHECKED');
      fs.writeFileSync(path.join(dir, 'results-2026-12-01.json'), '{bad json', 'utf8');
      assert.equal(loadAnswerKeyRecall(dir).status, 'NOT CHECKED');
    });
    for (const bad of [null, undefined, {}, { status: 'NOT CHECKED', reason: 'missing' }]) {
      const view = resolveAnswerKeyRecall(bad);
      assert.deepEqual([view.verified, view.status, view.datasets, view.totals], [false, 'NOT CHECKED', [], null]);
    }
    const base = JSON.parse(fs.readFileSync(COMMITTED_JSON, 'utf8'));
    const tamperCases = [
      ['INCONSISTENT_RECALL_RATE', { ...base, datasets: base.datasets.map((d) => (d.id === 'owasp-benchmark-java' ? { ...d, scoredRecall: 0.99 } : d)) }],
      ['INCONSISTENT_DATASET_COUNTS', { ...base, datasets: base.datasets.map((d) => (d.id === 'owasp-benchmark-java' ? { ...d, notCheckedVulnerable: 0 } : d)) }],
      ['DUPLICATE_DATASET_ID', { ...base, datasets: [...base.datasets, base.datasets[0]] }],
      ['TOTALS_MISMATCH', { ...base, totals: { ...base.totals, caught: 3308 } }],
      ['INVALID_CLASS_ROW', { ...base, classes: [null] }],
      ['INCONSISTENT_CLASS_RECALL', { ...base, classes: base.classes.map((c, i) => (i === 0 ? { ...c, recall: 0.01 } : c)) }],
      ['INVALID_TOP_LEVEL_STATUS', { ...base, status: 'FAILED' }],
    ];
    for (const [code, payload] of tamperCases) {
      const res = resolveAnswerKeyRecall(payload);
      assert.equal(res.verified, false, code);
      assert.equal(res.status, 'BLOCKED', `${code} must never return PASSED`);
      assert.ok(res.audit.violations.some((v) => v.code === code), `expected violation ${code}, got ${JSON.stringify(res.audit.violations)}`);
    }
  });
});

describe('GT-F.323 /precision wiring & anti-hand-typed copy control pair', () => {
  it('page.tsx and AnswerKeyRecall.tsx wire answer-key-recall.json with zero hand-typed stats (positive & negative control)', () => {
    const pageSrc = fs.readFileSync(PRECISION_PAGE, 'utf8');
    const compSrc = fs.readFileSync(RECALL_COMPONENT, 'utf8');
    assert.match(pageSrc, /from "\.\.\/data\/answer-key-recall\.json"/);
    assert.match(pageSrc, /resolveAnswerKeyRecall\(answerKeyRecall\)/);
    assert.match(pageSrc, /<AnswerKeyRecall\s+view=\{answerKeyView\}\s*\/>/);
    assert.match(compSrc, /Answer-key recall: NOT CHECKED/);
    assert.match(compSrc, /Answer-key recall: BLOCKED/);
    assert.doesNotMatch(pageSrc, /\b0 of 1415\b/);
    assert.doesNotMatch(compSrc, /\b0 of 1415\b/);

    const cli = spawnSync(process.execPath, [GUARD_CLI, '--json'], { encoding: 'utf8', cwd: ROOT });
    assert.equal(cli.status, 0, `check-precision-copy failed: ${cli.stdout}\n${cli.stderr}`);
    assert.deepEqual([JSON.parse(cli.stdout).status, JSON.parse(cli.stdout).findings], ['PASSED', []]);

    const poisoned = compSrc.replace('</section>', '<p>Recall: 0 of 1415 Java and 98.5% recall</p></section>');
    const scan = scanSource('website/app/precision/AnswerKeyRecall.tsx', poisoned);
    assert.ok(scan.findings.some((f) => f.ruleId === RULES.HAND_TYPED_RECALL_RATIO));
    assert.ok(scan.findings.some((f) => f.ruleId === RULES.HAND_TYPED_PRECISION_PCT));
    withTempDir((dir) => {
      const target = path.join(dir, 'website', 'app', 'precision', 'AnswerKeyRecall.tsx');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, poisoned, 'utf8');
      assert.deepEqual([scanPrecisionCopy(dir).status, scanPrecisionCopy(dir).exitCode], ['BLOCKED', 1]);
    });
  });
});
