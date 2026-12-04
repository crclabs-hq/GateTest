'use strict';

const { afterEach, describe, expect, spyOn, test } = require('bun:test');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  parseArgs,
  evaluateWithRealModule,
  scanExternalSuite,
  formatReport,
  runBenchmarkCli,
} = require('../scripts/go-python-benchmark');

const SCRIPT_PATH = path.resolve(__dirname, '../scripts/go-python-benchmark.js');

const tempDirs = [];

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('parseArgs', () => {
  test('returns default options when argv is empty', () => {
    expect(parseArgs([])).toEqual({ json: false, fixtureDir: null });
  });

  test('parses --json flag', () => {
    expect(parseArgs(['--json'])).toEqual({ json: true, fixtureDir: null });
  });

  test('parses --fixture-dir with separate value argument', () => {
    expect(parseArgs(['--fixture-dir', '/tmp/bench-fixtures'])).toEqual({
      json: false,
      fixtureDir: '/tmp/bench-fixtures',
    });
  });

  test('parses --fixture-dir= inline value syntax', () => {
    expect(parseArgs(['--fixture-dir=/tmp/bench-fixtures'])).toEqual({
      json: false,
      fixtureDir: '/tmp/bench-fixtures',
    });
  });

  test('parses combined flags in any order', () => {
    expect(parseArgs(['--json', '--fixture-dir', '/data/suites'])).toEqual({
      json: true,
      fixtureDir: '/data/suites',
    });
    expect(parseArgs(['--fixture-dir=/data/suites', '--json'])).toEqual({
      json: true,
      fixtureDir: '/data/suites',
    });
  });

  test('treats missing or empty --fixture-dir value as null', () => {
    expect(parseArgs(['--fixture-dir'])).toEqual({ json: false, fixtureDir: null });
    expect(parseArgs(['--fixture-dir='])).toEqual({ json: false, fixtureDir: null });
  });

  test('throws on unknown flags or positional arguments', () => {
    expect(() => parseArgs(['--verbose'])).toThrow('Unknown argument: --verbose');
    expect(() => parseArgs(['unexpected'])).toThrow('Unknown argument: unexpected');
  });
});

describe('formatReport', () => {
  const sampleReport = {
    go: {
      language: 'go',
      tp: 4,
      fp: 1,
      fn: 0,
      tn: 3,
      precision: 0.8,
      recall: 1,
      lowerBound: 0.51,
      classes: [
        {
          vulnClass: 'command-injection',
          cwe: 'CWE-78',
          tp: 4,
          fp: 1,
          fn: 0,
          tn: 3,
          precision: 0.8,
          recall: 1,
          lowerBound: 0.51,
        },
      ],
    },
    python: {
      language: 'python',
      tp: 0,
      fp: 0,
      fn: 0,
      tn: 2,
      precision: null,
      recall: undefined,
      lowerBound: null,
      classes: [
        {
          vulnClass: 'pickle-deserialization',
          cwe: 'CWE-502',
          tp: 0,
          fp: 0,
          fn: 0,
          tn: 2,
          precision: null,
          recall: undefined,
          lowerBound: null,
        },
      ],
    },
    externalSuites: [
      {
        id: 'gosec-samples',
        language: 'go',
        status: 'NOT CHECKED',
        reason: 'fixture directory not found',
      },
      {
        id: 'bandit-examples',
        language: 'python',
        status: 'CHECKED',
        files: 12,
        findings: 9,
        safeTwinFindings: 0,
      },
      {
        id: 'owasp-go',
        language: 'go',
        status: 'CHECKED',
        files: 8,
        findings: 4,
        safeTwinFindings: null,
      },
    ],
    summary: {
      tp: 4,
      fp: 1,
      fn: 0,
      tn: 5,
      precision: 0.8,
      recall: 1,
      lowerBound: 0.51,
    },
  };

  test('formats language sections, null percentages, external suites, and summary', () => {
    const text = formatReport(sampleReport);

    expect(text.endsWith('\n')).toBe(true);
    expect(text).toContain(
      '== GO Answer-Key Controls (TP=4 FP=1 FN=0 TN=3 prec= 80.0% rec=100.0% 95%LB= 51.0%) ==',
    );
    expect(text).toContain(
      '== PYTHON Answer-Key Controls (TP=0 FP=0 FN=0 TN=2 prec=  n/a rec=  n/a 95%LB=  n/a) ==',
    );
    expect(text).toContain('class                   CWE      TP  FP  FN  TN   prec    rec  95%LB');
    expect(text).toContain(
      'command-injection       CWE-78    4   1   0   3  80.0% 100.0%  51.0%',
    );
    expect(text).toContain(
      'pickle-deserialization  CWE-502   0   0   0   2   n/a   n/a   n/a',
    );
    expect(text).toContain('== External Benchmark Datasets ==');
    expect(text).toContain(
      '  gosec-samples   [go    ] NOT CHECKED — fixture directory not found',
    );
    expect(text).toContain(
      '  bandit-examples [python] CHECKED (files=12, findings=9, safeTwin=0)',
    );
    expect(text).toContain('  owasp-go        [go    ] CHECKED (files=8, findings=4)');
    expect(text).not.toContain('owasp-go        [go    ] CHECKED (files=8, findings=4, safeTwin=');
    expect(text).toContain(
      'Total: TP=4 FP=1 FN=0 TN=5 precision= 80.0% recall=100.0% 95%LB= 51.0%',
    );
  });
});

describe('evaluateWithRealModule', () => {
  test('evaluates a Go sample with real analyzers and cleans up temp directory', () => {
    const before = new Set(
      fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('gt-f319-go-')),
    );

    const findings = evaluateWithRealModule('go', {
      file: 'main.go',
      code: [
        'package main',
        '',
        'import (',
        '  "crypto/tls"',
        '  "os/exec"',
        ')',
        '',
        'func run(userInput string) {',
        '  _ = &tls.Config{InsecureSkipVerify: true}',
        '  _ = exec.Command("sh", "-c", userInput).Run()',
        '}',
        '',
      ].join('\n'),
    });

    expect(Array.isArray(findings)).toBe(true);
    expect(findings.length).toBeGreaterThan(0);
    for (const finding of findings) {
      expect(typeof finding).toBe('object');
      expect(finding).not.toBeNull();
    }

    const leaked = fs
      .readdirSync(os.tmpdir())
      .filter((name) => name.startsWith('gt-f319-go-') && !before.has(name));
    expect(leaked).toEqual([]);
  });

  test('evaluates a Python sample with real analyzers and cleans up temp directory', () => {
    const before = new Set(
      fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('gt-f319-python-')),
    );

    const findings = evaluateWithRealModule('python', {
      file: 'app.py',
      code: [
        'import os',
        'import pickle',
        'import subprocess',
        '',
        'def run(user_input, blob):',
        '    os.system(user_input)',
        '    subprocess.run(user_input, shell=True)',
        '    eval(user_input)',
        '    return pickle.loads(blob)',
        '',
      ].join('\n'),
    });

    expect(Array.isArray(findings)).toBe(true);
    expect(findings.length).toBeGreaterThan(0);
    for (const finding of findings) {
      expect(typeof finding).toBe('object');
      expect(finding).not.toBeNull();
    }

    const leaked = fs
      .readdirSync(os.tmpdir())
      .filter((name) => name.startsWith('gt-f319-python-') && !before.has(name));
    expect(leaked).toEqual([]);
  });

  test('cleans up temporary directory even when writing sample file fails', () => {
    const before = new Set(
      fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('gt-f319-go-')),
    );

    expect(() =>
      evaluateWithRealModule('go', {
        file: path.join('missing-subdir', 'main.go'),
        code: 'package main\n',
      }),
    ).toThrow();

    const leaked = fs
      .readdirSync(os.tmpdir())
      .filter((name) => name.startsWith('gt-f319-go-') && !before.has(name));
    expect(leaked).toEqual([]);
  });
});

describe('scanExternalSuite', () => {
  test('scans a Go external suite directory and sums AST findings and module errors', () => {
    const dir = makeTempDir('gt-bench-go-suite-');
    fs.writeFileSync(
      path.join(dir, 'main.go'),
      'package main\n\nimport "crypto/tls"\n\nfunc cfg() *tls.Config { return &tls.Config{InsecureSkipVerify: true} }\n',
      'utf8',
    );

    const result = scanExternalSuite({ language: 'go', dir }, {});

    expect(result.status).toBe('CHECKED');
    expect(typeof result.astFindings).toBe('number');
    expect(typeof result.moduleErrors).toBe('number');
    expect(result.astFindings).toBeGreaterThanOrEqual(0);
    expect(result.moduleErrors).toBeGreaterThanOrEqual(0);
    expect(result.findings).toBe(result.astFindings + result.moduleErrors);
  });

  test('scans Python unsafeSubdir when present and leaves safeTwinFindings null when omitted', () => {
    const dir = makeTempDir('gt-bench-py-sub-');
    const unsafeDir = path.join(dir, 'unsafe');
    fs.mkdirSync(unsafeDir, { recursive: true });
    fs.writeFileSync(
      path.join(unsafeDir, 'vuln.py'),
      'import subprocess\nsubprocess.run("ls", shell=True)\n',
      'utf8',
    );

    const result = scanExternalSuite(
      { language: 'python', dir, safeTwinDir: null },
      { unsafeSubdir: 'unsafe' },
    );

    expect(result.status).toBe('CHECKED');
    expect(typeof result.findings).toBe('number');
    expect(result.findings).toBeGreaterThanOrEqual(0);
    expect(result.safeTwinFindings).toBeNull();
  });

  test('falls back to entry.dir when unsafeSubdir is absent and scans safeTwinDir', () => {
    const dir = makeTempDir('gt-bench-py-root-');
    const safeDir = makeTempDir('gt-bench-py-safe-');
    fs.writeFileSync(path.join(dir, 'vuln.py'), 'eval(input())\n', 'utf8');
    fs.writeFileSync(path.join(safeDir, 'safe.py'), 'def add(a, b):\n    return a + b\n', 'utf8');

    const result = scanExternalSuite(
      { language: 'python', dir, safeTwinDir: safeDir },
      { unsafeSubdir: 'missing-subdir' },
    );

    expect(result.status).toBe('CHECKED');
    expect(typeof result.findings).toBe('number');
    expect(result.findings).toBeGreaterThanOrEqual(0);
    expect(typeof result.safeTwinFindings).toBe('number');
    expect(result.safeTwinFindings).toBeGreaterThanOrEqual(0);
  });
});

describe('runBenchmarkCli', () => {
  test('writes valid JSON report to stdout in --json mode', () => {
    const emptyFixtures = makeTempDir('gt-bench-empty-json-');
    let output = '';
    const writeSpy = spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      output += String(chunk);
      return true;
    });

    try {
      const report = runBenchmarkCli(['--json', '--fixture-dir', emptyFixtures]);

      expect(report.go.language).toBe('go');
      expect(report.python.language).toBe('python');
      expect(Array.isArray(report.go.classes)).toBe(true);
      expect(Array.isArray(report.python.classes)).toBe(true);
      expect(Array.isArray(report.externalSuites)).toBe(true);
      expect(typeof report.summary.tp).toBe('number');
      expect(output.endsWith('\n')).toBe(true);
      expect(JSON.parse(output)).toEqual(report);
    } finally {
      writeSpy.mockRestore();
    }
  });

  test('writes formatted report to stdout in default text mode', () => {
    const emptyFixtures = makeTempDir('gt-bench-empty-text-');
    let output = '';
    const writeSpy = spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      output += String(chunk);
      return true;
    });

    try {
      const report = runBenchmarkCli(['--fixture-dir=' + emptyFixtures]);

      expect(output).toBe(formatReport(report));
      expect(output).toContain('== GO Answer-Key Controls');
      expect(output).toContain('== PYTHON Answer-Key Controls');
      expect(output).toContain('== External Benchmark Datasets ==');
      expect(output).toContain('Total: TP=');
    } finally {
      writeSpy.mockRestore();
    }
  });

  test('throws on invalid CLI arguments without writing to stdout', () => {
    let output = '';
    const writeSpy = spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      output += String(chunk);
      return true;
    });

    try {
      expect(() => runBenchmarkCli(['--unknown-flag'])).toThrow(
        'Unknown argument: --unknown-flag',
      );
      expect(output).toBe('');
    } finally {
      writeSpy.mockRestore();
    }
  });

  test('CLI entrypoint exits with code 2 and error message on invalid arguments', () => {
    const proc = spawnSync(process.execPath, [SCRIPT_PATH, '--invalid-flag'], {
      encoding: 'utf8',
      timeout: 15000,
    });

    expect(proc.status).toBe(2);
    expect(proc.stderr).toContain('go-python-benchmark: Unknown argument: --invalid-flag');
  });
});
