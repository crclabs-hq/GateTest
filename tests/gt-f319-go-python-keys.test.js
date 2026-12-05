'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  GO_KEY_PAIRS,
  PYTHON_KEY_PAIRS,
  scoreControlPairs,
  loadExternalSuites,
  evaluateGoPythonBenchmark,
} = require('../src/core/go-python-answer-key');
const { evaluateWithRealModule } = require('../scripts/go-python-benchmark');

const ROOT = path.resolve(__dirname, '..');

describe('GT-F.319 Go & Python Answer-Key Benchmark Harness', () => {
  it('Go key scores all 5 required classes with unsafe + safe-twin controls via real Go analyzers', () => {
    const res = scoreControlPairs('go', GO_KEY_PAIRS, (s) => evaluateWithRealModule('go', s));
    const names = res.classes.map((c) => c.vulnClass);
    assert.deepEqual(names, ['command-injection', 'path-traversal', 'sql-injection', 'ssrf', 'xss']);

    const byClass = Object.fromEntries(res.classes.map((c) => [c.vulnClass, c]));
    for (const detected of ['command-injection', 'path-traversal', 'sql-injection']) {
      assert.equal(byClass[detected].tp, 1, `expected Go TP on ${detected}`);
      assert.equal(byClass[detected].fp, 0, `expected 0 FP on safe twin for ${detected}`);
      assert.equal(byClass[detected].tn, 1, `expected Go TN on safe twin for ${detected}`);
      assert.equal(byClass[detected].recall, 1);
      assert.equal(byClass[detected].precision, 1);
    }
    for (const c of res.classes) {
      assert.equal(c.fp, 0, `safe twin must stay quiet for Go ${c.vulnClass}`);
      assert.equal(c.tn, 1);
    }
    assert.ok(res.tp >= 3 && res.fp === 0, `expected >=3 Go TPs and 0 FPs, got tp=${res.tp} fp=${res.fp}`);
    assert.ok(res.lowerBound > 0 && res.lowerBound <= 1);
  });

  it('Python key scores all 7 required classes with real Python analyzers and FP < TP', () => {
    const res = scoreControlPairs('python', PYTHON_KEY_PAIRS, (s) => evaluateWithRealModule('python', s));
    const names = res.classes.map((c) => c.vulnClass);
    assert.deepEqual(names, [
      'sql-injection', 'command-injection', 'eval-exec',
      'yaml-unsafe-load', 'pickle-deserialization', 'ssrf', 'weak-hash',
    ]);

    const byClass = Object.fromEntries(res.classes.map((c) => [c.vulnClass, c]));
    for (const detected of ['sql-injection', 'command-injection', 'eval-exec', 'yaml-unsafe-load', 'pickle-deserialization']) {
      assert.equal(byClass[detected].tp, 1, `expected Python TP on ${detected}`);
      assert.equal(byClass[detected].fp, 0, `expected 0 FP on safe twin for ${detected}`);
      assert.equal(byClass[detected].recall, 1);
      assert.equal(byClass[detected].precision, 1);
    }
    assert.equal(res.fp, 0, 'every Python safe twin must remain quiet');
    assert.ok(res.fpBelowTp, `expected Python FP (${res.fp}) < TP (${res.tp})`);
    assert.ok(res.tp >= 5, `expected >=5 Python TPs, got ${res.tp}`);
  });

  it('missing external datasets report NOT CHECKED with explicit reasons and present suites are discovered', () => {
    const noDir = loadExternalSuites(null);
    assert.deepEqual(noDir.map((s) => s.id), ['go-test-bench', 'gosec', 'vulpy', 'DSVW', 'PyGoat']);
    for (const s of noDir) {
      assert.equal(s.status, 'NOT CHECKED');
      assert.ok(s.reason && s.reason.length > 0, `missing reason for ${s.id}`);
    }

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f319-ext-'));
    try {
      const vulpyBad = path.join(tmp, 'vulpy', 'bad');
      const vulpyGood = path.join(tmp, 'vulpy', 'good');
      fs.mkdirSync(vulpyBad, { recursive: true });
      fs.mkdirSync(vulpyGood, { recursive: true });
      fs.writeFileSync(path.join(vulpyBad, 'app.py'), 'print(1)\n', 'utf8');
      fs.writeFileSync(path.join(vulpyGood, 'app.py'), 'print(1)\n', 'utf8');

      const suites = loadExternalSuites(tmp);
      const byId = Object.fromEntries(suites.map((s) => [s.id, s]));
      assert.equal(byId.vulpy.status, 'PRESENT');
      assert.equal(byId.vulpy.files, 2);
      assert.equal(byId.vulpy.safeTwinDir, vulpyGood);
      assert.equal(byId['go-test-bench'].status, 'NOT CHECKED');
      assert.match(byId['go-test-bench'].reason, /not present/i);
      assert.equal(byId.gosec.status, 'NOT CHECKED');
      assert.equal(byId.DSVW.status, 'NOT CHECKED');
      assert.equal(byId.PyGoat.status, 'NOT CHECKED');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('planted false positive on a safe twin lowers precision and Wilson 95% lower bound', () => {
    const clean = evaluateGoPythonBenchmark();
    const poisoned = evaluateGoPythonBenchmark({
      pythonEvaluator: (sample) => {
        const base = evaluateWithRealModule('python', sample);
        if (sample.file === 'sqli_safe.py') return [...base, { rule: 'python:taint-sqli' }];
        return base;
      },
    });
    assert.equal(clean.python.fp, 0);
    assert.equal(poisoned.python.fp, 1);
    assert.ok(poisoned.python.precision < clean.python.precision, 'planted FP must lower precision');
    assert.ok(poisoned.python.lowerBound < clean.python.lowerBound, 'planted FP must lower Wilson 95% bound');
  });

  it('CLI runner emits valid JSON report with per-language metrics and NOT CHECKED external status', () => {
    const raw = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'go-python-benchmark.js'), '--json'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    const parsed = JSON.parse(raw);
    assert.equal(parsed.go.classes.length, 5);
    assert.equal(parsed.python.classes.length, 7);
    assert.equal(parsed.externalSuites.length, 5);
    assert.ok(parsed.externalSuites.every((s) => s.status === 'NOT CHECKED'));
    assert.ok(parsed.python.fp < parsed.python.tp);
  });
});
