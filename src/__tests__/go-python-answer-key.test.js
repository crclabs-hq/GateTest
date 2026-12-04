'use strict';

const { describe, test, expect, afterEach } = require('bun:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  GO_KEY_PAIRS,
  PYTHON_KEY_PAIRS,
  EXTERNAL_SUITES,
  matchesClassRule,
  summarizeCounts,
  scoreControlPairs,
  loadExternalSuites,
  defaultGoEvaluator,
  defaultPythonEvaluator,
  evaluateGoPythonBenchmark,
} = require('../core/go-python-answer-key');

const tempDirs = [];

function makeTempDir(prefix = 'go-py-answer-key-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeFixtureFile(root, relPath, content = '// fixture\n') {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('answer-key fixtures and suite definitions', () => {
  test('GO_KEY_PAIRS defines 5 frozen unsafe/safe Go control pairs', () => {
    expect(Object.isFrozen(GO_KEY_PAIRS)).toBe(true);
    expect(GO_KEY_PAIRS.length).toBe(5);

    const classes = GO_KEY_PAIRS.map((p) => p.vulnClass);
    expect(classes).toEqual([
      'command-injection',
      'path-traversal',
      'sql-injection',
      'ssrf',
      'xss',
    ]);

    for (const entry of GO_KEY_PAIRS) {
      expect(Object.isFrozen(entry)).toBe(true);
      expect(Object.isFrozen(entry.unsafe)).toBe(true);
      expect(Object.isFrozen(entry.safe)).toBe(true);
      expect(entry.cwe).toMatch(/^CWE-\d+$/);
      expect(entry.rulePrefixes.length).toBeGreaterThan(0);
      expect(entry.unsafe.file.endsWith('.go')).toBe(true);
      expect(entry.safe.file.endsWith('.go')).toBe(true);
      expect(entry.unsafe.code).not.toBe(entry.safe.code);
      expect(entry.unsafe.code.length).toBeGreaterThan(0);
      expect(entry.safe.code.length).toBeGreaterThan(0);
    }
  });

  test('PYTHON_KEY_PAIRS defines 7 frozen unsafe/safe Python control pairs', () => {
    expect(Object.isFrozen(PYTHON_KEY_PAIRS)).toBe(true);
    expect(PYTHON_KEY_PAIRS.length).toBe(7);

    const classes = PYTHON_KEY_PAIRS.map((p) => p.vulnClass);
    expect(classes).toEqual([
      'sql-injection',
      'command-injection',
      'eval-exec',
      'yaml-unsafe-load',
      'pickle-deserialization',
      'ssrf',
      'weak-hash',
    ]);

    for (const entry of PYTHON_KEY_PAIRS) {
      expect(Object.isFrozen(entry)).toBe(true);
      expect(Object.isFrozen(entry.unsafe)).toBe(true);
      expect(Object.isFrozen(entry.safe)).toBe(true);
      expect(entry.cwe).toMatch(/^CWE-\d+$/);
      expect(entry.rulePrefixes.length).toBeGreaterThan(0);
      expect(entry.unsafe.file.endsWith('.py')).toBe(true);
      expect(entry.safe.file.endsWith('.py')).toBe(true);
      expect(entry.unsafe.code).not.toBe(entry.safe.code);
    }

    const evalPair = PYTHON_KEY_PAIRS.find((p) => p.vulnClass === 'eval-exec');
    expect(evalPair.unsafe.code).toContain('eval(expr)');
    expect(evalPair.safe.code).toContain('ast.literal_eval(expr)');
  });

  test('EXTERNAL_SUITES lists the expected Go and Python benchmark suites', () => {
    expect(Object.isFrozen(EXTERNAL_SUITES)).toBe(true);
    expect(EXTERNAL_SUITES.map((s) => s.id)).toEqual([
      'go-test-bench',
      'gosec',
      'vulpy',
      'DSVW',
      'PyGoat',
    ]);

    const vulpy = EXTERNAL_SUITES.find((s) => s.id === 'vulpy');
    expect(vulpy.safeTwinSubdir).toBe('good');
    expect(vulpy.unsafeSubdir).toBe('bad');
  });
});

describe('matchesClassRule', () => {
  test('matches exact rule IDs and colon-namespaced sub-rules only', () => {
    const prefixes = ['security:go-ssrf', 'ssrf:tainted-url'];

    expect(matchesClassRule('security:go-ssrf', prefixes)).toBe(true);
    expect(matchesClassRule('security:go-ssrf:http-get', prefixes)).toBe(true);
    expect(matchesClassRule('ssrf:tainted-url:deep:sub', prefixes)).toBe(true);

    expect(matchesClassRule('security:go-ssrf-v2', prefixes)).toBe(false);
    expect(matchesClassRule('security:go-xss', prefixes)).toBe(false);
    expect(matchesClassRule('', prefixes)).toBe(false);
    expect(matchesClassRule(null, prefixes)).toBe(false);
    expect(matchesClassRule(undefined, prefixes)).toBe(false);
    expect(matchesClassRule('security:go-ssrf', [])).toBe(false);
  });
});

describe('summarizeCounts', () => {
  test('returns null ratios and lowerBound when denominators are zero', () => {
    expect(summarizeCounts(0, 0, 0, 0)).toEqual({
      tp: 0,
      fp: 0,
      fn: 0,
      tn: 0,
      precision: null,
      recall: null,
      lowerBound: null,
    });
  });

  test('computes rounded precision, recall, and canonical 95% lowerBound', () => {
    const summary = summarizeCounts(1, 2, 0, 3);
    expect(summary.tp).toBe(1);
    expect(summary.fp).toBe(2);
    expect(summary.fn).toBe(0);
    expect(summary.tn).toBe(3);
    expect(summary.precision).toBe(0.3333);
    expect(summary.recall).toBe(1);
    expect(typeof summary.lowerBound).toBe('number');
    expect(summary.lowerBound).toBeGreaterThanOrEqual(0);
    expect(summary.lowerBound).toBeLessThanOrEqual(summary.precision);
  });

  test('handles zero positives with non-zero false negatives and monotonicity of lowerBound', () => {
    const missed = summarizeCounts(0, 0, 4, 4);
    expect(missed.precision).toBeNull();
    expect(missed.recall).toBe(0);
    expect(missed.lowerBound).toBeNull();

    const smallPerfect = summarizeCounts(5, 0, 0, 5);
    const largePerfect = summarizeCounts(20, 0, 0, 20);
    const noisy = summarizeCounts(5, 5, 0, 0);

    expect(smallPerfect.precision).toBe(1);
    expect(largePerfect.lowerBound).toBeGreaterThan(smallPerfect.lowerBound);
    expect(noisy.lowerBound).toBeLessThan(smallPerfect.lowerBound);
  });
});

describe('scoreControlPairs', () => {
  test('scores a perfect detector with 100% precision, 100% recall, and fpBelowTp true', () => {
    const result = scoreControlPairs('go', GO_KEY_PAIRS, (sample) => {
      const matchedPair = GO_KEY_PAIRS.find((p) => p.unsafe.file === sample.file);
      if (!matchedPair) return [];
      return [{ rule: matchedPair.rulePrefixes[0] }];
    });

    expect(result.language).toBe('go');
    expect(result.tp).toBe(5);
    expect(result.fp).toBe(0);
    expect(result.fn).toBe(0);
    expect(result.tn).toBe(5);
    expect(result.precision).toBe(1);
    expect(result.recall).toBe(1);
    expect(result.fpBelowTp).toBe(true);
    expect(typeof result.lowerBound).toBe('number');
    expect(result.classes.length).toBe(5);
    for (const cls of result.classes) {
      expect(cls.tp).toBe(1);
      expect(cls.fp).toBe(0);
      expect(cls.fn).toBe(0);
      expect(cls.tn).toBe(1);
      expect(cls.unsafeRules.length).toBe(1);
      expect(cls.safeRules).toEqual([]);
    }
  });

  test('handles null/empty evaluator outputs and ignores unrelated rule IDs', () => {
    const nullResult = scoreControlPairs('python', PYTHON_KEY_PAIRS, () => null);
    expect(nullResult.tp).toBe(0);
    expect(nullResult.fp).toBe(0);
    expect(nullResult.fn).toBe(7);
    expect(nullResult.tn).toBe(7);
    expect(nullResult.precision).toBeNull();
    expect(nullResult.recall).toBe(0);
    expect(nullResult.lowerBound).toBeNull();
    expect(nullResult.fpBelowTp).toBe(false);

    const unrelatedResult = scoreControlPairs('go', GO_KEY_PAIRS, () => [
      { rule: 'style:unused-var' },
      { rule: 'style:unused-var' },
    ]);
    expect(unrelatedResult.tp).toBe(0);
    expect(unrelatedResult.fp).toBe(0);
    expect(unrelatedResult.fn).toBe(5);
    expect(unrelatedResult.tn).toBe(5);
    expect(unrelatedResult.classes[0].unsafeRules).toEqual(['style:unused-var']);
    expect(unrelatedResult.classes[0].safeRules).toEqual(['style:unused-var']);
  });

  test('supports finding.name fallback, colon sub-rules, deduplication, and counts FPs on safe twins', () => {
    const subset = GO_KEY_PAIRS.slice(0, 3);
    const result = scoreControlPairs('go', subset, (sample) => {
      if (sample.file === 'cmdi_unsafe.go') {
        return [
          { name: 'go:exec-command:shell-sh' },
          { name: 'go:exec-command:shell-sh' },
        ];
      }
      if (sample.file === 'pathtraversal_unsafe.go' || sample.file === 'pathtraversal_safe.go') {
        return [{ rule: 'security:go-path-traversal' }];
      }
      return [];
    });

    expect(result.tp).toBe(2);
    expect(result.fp).toBe(1);
    expect(result.fn).toBe(1);
    expect(result.tn).toBe(2);
    expect(result.precision).toBe(0.6667);
    expect(result.recall).toBe(0.6667);
    expect(result.fpBelowTp).toBe(true);

    expect(result.classes[0].unsafeRules).toEqual(['go:exec-command:shell-sh']);
    expect(result.classes[0].tp).toBe(1);
    expect(result.classes[1].tp).toBe(1);
    expect(result.classes[1].fp).toBe(1);
    expect(result.classes[2].fn).toBe(1);
    expect(result.classes[2].tn).toBe(1);
  });
});

describe('loadExternalSuites', () => {
  test('reports NOT CHECKED for all suites when fixtureDir is omitted or missing', () => {
    const noDir = loadExternalSuites();
    expect(noDir.length).toBe(EXTERNAL_SUITES.length);
    for (const suite of noDir) {
      expect(suite.status).toBe('NOT CHECKED');
      expect(suite.reason).toBe('No fixture directory provided');
      expect(suite.dir).toBeNull();
      expect(suite.files).toBe(0);
    }

    const missingPath = path.join(os.tmpdir(), `non-existent-bench-${Date.now()}-${Math.random()}`);
    const missing = loadExternalSuites(missingPath);
    expect(missing.length).toBe(EXTERNAL_SUITES.length);
    for (const suite of missing) {
      expect(suite.status).toBe('NOT CHECKED');
      expect(suite.reason).toContain('Fixture directory not found:');
      expect(suite.dir).toBeNull();
      expect(suite.files).toBe(0);
    }
  });

  test('reports NOT CHECKED when fixtureDir is a regular file or empty directory', () => {
    const root = makeTempDir();
    const filePath = writeFixtureFile(root, 'not-a-dir.txt', 'hello');

    const fileResult = loadExternalSuites(filePath);
    for (const suite of fileResult) {
      expect(suite.status).toBe('NOT CHECKED');
      expect(suite.reason).toContain('Fixture directory not found:');
    }

    const emptyDir = makeTempDir();
    const emptyResult = loadExternalSuites(emptyDir);
    for (const suite of emptyResult) {
      expect(suite.status).toBe('NOT CHECKED');
      expect(suite.reason).toContain(`Dataset "${suite.id}" not present under`);
      expect(suite.dir).toBeNull();
      expect(suite.files).toBe(0);
    }
  });

  test('detects present suites, skips ignored directories, respects depth bound, and detects vulpy safeTwinDir', () => {
    const root = makeTempDir();

    // go-test-bench via alternate candidate path with valid + skipped files + deep file beyond depth 8
    writeFixtureFile(root, 'p2-1-oss-targets/oss-go-test-bench/main.go', 'package main\n');
    writeFixtureFile(root, 'p2-1-oss-targets/oss-go-test-bench/sub/handler.go', 'package sub\n');
    writeFixtureFile(root, 'p2-1-oss-targets/oss-go-test-bench/vendor/ignored.go', 'package vendor\n');
    writeFixtureFile(root, 'p2-1-oss-targets/oss-go-test-bench/node_modules/ignored.go', 'package nm\n');
    writeFixtureFile(root, 'p2-1-oss-targets/oss-go-test-bench/README.md', '# readme\n');
    writeFixtureFile(root, 'p2-1-oss-targets/oss-go-test-bench/d1/d2/d3/d4/d5/d6/d7/d8/d9/too_deep.go', 'package deep\n');

    // gosec directory present but contains 0 .go files (only .txt and skipped .git/.go)
    writeFixtureFile(root, 'gosec/notes.txt', 'empty');
    writeFixtureFile(root, 'gosec/.git/ignored.go', 'package ignored\n');

    // vulpy present with good/ safe-twin directory
    writeFixtureFile(root, 'realvuln-targets/realvuln-vulpy/bad/app.py', 'x = 1\n');
    writeFixtureFile(root, 'realvuln-targets/realvuln-vulpy/good/app.py', 'x = 2\n');
    writeFixtureFile(root, 'realvuln-targets/realvuln-vulpy/__pycache__/cached.py', 'x = 3\n');

    const scannedIds = [];
    const suites = loadExternalSuites(root, {
      scanSuite(base, suiteDef) {
        scannedIds.push(suiteDef.id);
        return { scanned: true, extChecked: suiteDef.ext, fileCountSeen: base.files };
      },
    });

    const byId = Object.fromEntries(suites.map((s) => [s.id, s]));

    expect(byId['go-test-bench'].status).toBe('PRESENT');
    expect(byId['go-test-bench'].files).toBe(2);
    expect(byId['go-test-bench'].safeTwinDir).toBeNull();
    expect(byId['go-test-bench'].scanned).toBe(true);
    expect(byId['go-test-bench'].extChecked).toBe('.go');

    expect(byId.gosec.status).toBe('NOT CHECKED');
    expect(byId.gosec.files).toBe(0);
    expect(byId.gosec.dir).toBe(path.join(root, 'gosec'));
    expect(byId.gosec.reason).toContain('contains 0 .go files');
    expect(byId.gosec.scanned).toBeUndefined();

    expect(byId.vulpy.status).toBe('PRESENT');
    expect(byId.vulpy.files).toBe(2);
    expect(byId.vulpy.safeTwinDir).toBe(path.join(root, 'realvuln-targets/realvuln-vulpy/good'));
    expect(byId.vulpy.scanned).toBe(true);
    expect(byId.vulpy.fileCountSeen).toBe(2);

    expect(byId.DSVW.status).toBe('NOT CHECKED');
    expect(byId.PyGoat.status).toBe('NOT CHECKED');
    expect(scannedIds).toEqual(['go-test-bench', 'vulpy']);
  });

  test('sets vulpy safeTwinDir to null when good/ subdir is absent', () => {
    const root = makeTempDir();
    writeFixtureFile(root, 'vulpy/bad/vuln.py', 'print(1)\n');

    const suites = loadExternalSuites(root);
    const vulpy = suites.find((s) => s.id === 'vulpy');

    expect(vulpy.status).toBe('PRESENT');
    expect(vulpy.files).toBe(1);
    expect(vulpy.safeTwinDir).toBeNull();
  });
});

describe('evaluateGoPythonBenchmark', () => {
  test('combines Go, Python, and external suite results into unified summary', () => {
    const root = makeTempDir();
    writeFixtureFile(root, 'DSVW/dsvw.py', 'pass\n');

    const result = evaluateGoPythonBenchmark({
      fixtureDir: root,
      goEvaluator(sample) {
        const matched = GO_KEY_PAIRS.find((p) => p.unsafe.file === sample.file);
        return matched ? [{ rule: matched.rulePrefixes[0] }] : [];
      },
      pythonEvaluator(sample) {
        // Hit 5 of 7 unsafe Python samples and 1 safe twin FP
        if (sample.file === 'sqli_safe.py') return [{ rule: 'python:taint-sqli' }];
        const idx = PYTHON_KEY_PAIRS.findIndex((p) => p.unsafe.file === sample.file);
        if (idx >= 0 && idx < 5) return [{ rule: PYTHON_KEY_PAIRS[idx].rulePrefixes[0] }];
        return [];
      },
    });

    expect(result.go.tp).toBe(5);
    expect(result.go.fp).toBe(0);
    expect(result.go.fn).toBe(0);
    expect(result.go.tn).toBe(5);

    expect(result.python.tp).toBe(5);
    expect(result.python.fp).toBe(1);
    expect(result.python.fn).toBe(2);
    expect(result.python.tn).toBe(6);

    expect(result.summary.tp).toBe(10);
    expect(result.summary.fp).toBe(1);
    expect(result.summary.fn).toBe(2);
    expect(result.summary.tn).toBe(11);
    expect(result.summary.precision).toBe(0.9091);
    expect(result.summary.recall).toBe(0.8333);
    expect(typeof result.summary.lowerBound).toBe('number');

    const dsvw = result.externalSuites.find((s) => s.id === 'DSVW');
    expect(dsvw.status).toBe('PRESENT');
    expect(dsvw.files).toBe(1);
  });

  test('executes end-to-end with default Go and Python evaluators and preserves count invariants', () => {
    expect(Array.isArray(defaultGoEvaluator(GO_KEY_PAIRS[0].unsafe))).toBe(true);
    expect(Array.isArray(defaultPythonEvaluator(PYTHON_KEY_PAIRS[0].unsafe))).toBe(true);

    const result = evaluateGoPythonBenchmark();

    expect(result.go.language).toBe('go');
    expect(result.go.classes.length).toBe(GO_KEY_PAIRS.length);
    expect(result.go.tp + result.go.fn).toBe(GO_KEY_PAIRS.length);
    expect(result.go.fp + result.go.tn).toBe(GO_KEY_PAIRS.length);

    expect(result.python.language).toBe('python');
    expect(result.python.classes.length).toBe(PYTHON_KEY_PAIRS.length);
    expect(result.python.tp + result.python.fn).toBe(PYTHON_KEY_PAIRS.length);
    expect(result.python.fp + result.python.tn).toBe(PYTHON_KEY_PAIRS.length);

    expect(result.summary.tp).toBe(result.go.tp + result.python.tp);
    expect(result.summary.fp).toBe(result.go.fp + result.python.fp);
    expect(result.summary.fn).toBe(result.go.fn + result.python.fn);
    expect(result.summary.tn).toBe(result.go.tn + result.python.tn);

    expect(result.externalSuites.length).toBe(EXTERNAL_SUITES.length);
    for (const suite of result.externalSuites) {
      expect(suite.status).toBe('NOT CHECKED');
    }
  });
});
