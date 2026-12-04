'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, test, expect } = require('bun:test');
const {
  parseArgs,
  runRealModulesOnItem,
  runBenchmark,
  formatTable,
} = require('../../scripts/iac-ci-benchmark');

describe('parseArgs', () => {
  test('returns default options when argv is empty', () => {
    expect(parseArgs([])).toEqual({ json: false, fixtureDir: null });
  });

  test('parses --json flag', () => {
    expect(parseArgs(['--json'])).toEqual({ json: true, fixtureDir: null });
  });

  test('parses space-separated --fixture-dir option', () => {
    expect(parseArgs(['--fixture-dir', '/tmp/ext-suite'])).toEqual({
      json: false,
      fixtureDir: '/tmp/ext-suite',
    });
  });

  test('parses equals-delimited --fixture-dir= option', () => {
    expect(parseArgs(['--fixture-dir=/tmp/ext-suite'])).toEqual({
      json: false,
      fixtureDir: '/tmp/ext-suite',
    });
  });

  test('parses combined options in any order', () => {
    expect(parseArgs(['--json', '--fixture-dir', './fixtures'])).toEqual({
      json: true,
      fixtureDir: './fixtures',
    });
    expect(parseArgs(['--fixture-dir=./fixtures', '--json'])).toEqual({
      json: true,
      fixtureDir: './fixtures',
    });
  });

  test('throws on unknown option', () => {
    expect(() => parseArgs(['--unknown'])).toThrow('Unknown option: --unknown');
  });

  test('throws when --fixture-dir has no following argument', () => {
    expect(() => parseArgs(['--fixture-dir'])).toThrow('Unknown option: --fixture-dir');
  });
});

describe('runRealModulesOnItem', () => {
  test('rejects relative path traversal outside temp root', async () => {
    const registry = new Map();
    const res = await runRealModulesOnItem(
      { file: '../escape.tf', content: 'resource {}' },
      ['terraform'],
      registry,
    );
    expect(res).toEqual({ error: 'unsafe fixture path: ../escape.tf' });
  });

  test('rejects absolute fixture paths', async () => {
    const registry = new Map();
    const res = await runRealModulesOnItem(
      { file: '/etc/passwd', content: 'x' },
      ['terraform'],
      registry,
    );
    expect(res).toEqual({ error: 'unsafe fixture path: /etc/passwd' });
  });

  test('rejects root-resolving fixture path', async () => {
    const registry = new Map();
    const res = await runRealModulesOnItem(
      { file: '.', content: 'x' },
      ['terraform'],
      registry,
    );
    expect(res).toEqual({ error: 'unsafe fixture path: .' });
  });

  test('returns error when a requested module is missing from registry', async () => {
    const registry = new Map();
    const res = await runRealModulesOnItem(
      { file: 'main.tf', content: 'resource {}' },
      ['missingMod'],
      registry,
    );
    expect(res).toEqual({ error: 'module "missingMod" failed to load' });
  });

  test('writes nested fixture, records failed checks with defaults, and removes temp dir', async () => {
    let seenRoot = null;
    let seenContent = null;
    const registry = new Map([
      [
        'ciSecurity',
        {
          async run(result, { projectRoot }) {
            seenRoot = projectRoot;
            seenContent = fs.readFileSync(
              path.join(projectRoot, '.github/workflows/ci.yml'),
              'utf8',
            );
            result.addCheck('pinned-actions', true);
            result.addCheck('pull-request-target', false);
            result.addCheck('broad-permissions', false, {
              severity: 'warning',
              file: 'custom.yml',
            });
          },
        },
      ],
      [
        'shell',
        {
          async run(result) {
            result.addCheck('unquoted-var', false, { severity: 'high' });
          },
        },
      ],
    ]);

    const item = { file: '.github/workflows/ci.yml', content: 'on: push\n' };
    const res = await runRealModulesOnItem(item, ['ciSecurity', 'shell'], registry);

    expect(seenContent).toBe('on: push\n');
    expect(seenRoot).toBeTruthy();
    expect(fs.existsSync(seenRoot)).toBe(false);
    expect(res).toEqual({
      findings: [
        {
          module: 'ciSecurity',
          name: 'pull-request-target',
          severity: 'error',
          file: '.github/workflows/ci.yml',
        },
        {
          module: 'ciSecurity',
          name: 'broad-permissions',
          severity: 'warning',
          file: 'custom.yml',
        },
        {
          module: 'shell',
          name: 'unquoted-var',
          severity: 'high',
          file: '.github/workflows/ci.yml',
        },
      ],
      unparsedFiles: 0,
    });
  });

  test('returns empty findings when every check passes', async () => {
    const registry = new Map([
      [
        'dockerfile',
        {
          async run(result) {
            result.addCheck('non-root-user', true);
          },
        },
      ],
    ]);

    const res = await runRealModulesOnItem(
      { file: 'Dockerfile', content: 'FROM alpine:3.20\nUSER app\n' },
      ['dockerfile'],
      registry,
    );
    expect(res).toEqual({ findings: [], unparsedFiles: 0 });
  });

  test('cleans up temp directory when a module throws', async () => {
    let seenRoot = null;
    const registry = new Map([
      [
        'boom',
        {
          async run(_result, { projectRoot }) {
            seenRoot = projectRoot;
            throw new Error('module crashed');
          },
        },
      ],
    ]);

    await expect(
      runRealModulesOnItem({ file: 'main.tf', content: 'x' }, ['boom'], registry),
    ).rejects.toThrow('module crashed');
    expect(seenRoot).toBeTruthy();
    expect(fs.existsSync(seenRoot)).toBe(false);
  });
});

describe('formatTable', () => {
  test('formats classes, totals, n/a metrics, NOT CHECKED classes, and NOT CHECKED external suite', () => {
    const report = {
      milestone: 'GT-F.318',
      classes: {
        terraform: {
          modules: ['terraform'],
          tp: 4,
          fp: 1,
          fn: 0,
          tn: 5,
          precision: 0.8,
          recall: 1,
          precisionLowerBound: 0.3755,
          status: 'SCORED',
        },
        ci: {
          modules: ['ciSecurity', 'bashSafety', 'shell'],
          tp: 0,
          fp: 0,
          fn: 2,
          tn: 2,
          precision: null,
          recall: 0,
          precisionLowerBound: undefined,
          status: 'SCORED',
        },
      },
      totals: {
        tp: 4,
        fp: 1,
        fn: 2,
        tn: 7,
        precision: 0.8,
        recall: 0.666666,
        precisionLowerBound: 0.3755,
      },
      notCheckedCount: 1,
      notCheckedClasses: [
        { class: 'helm', status: 'NOT CHECKED', reason: 'no module claimed', itemCount: 2 },
      ],
      externalSuite: {
        status: 'NOT CHECKED',
        dir: null,
        reason: 'no --fixture-dir provided',
      },
      evidenceNote: 'Built-in pairs only.',
    };

    const table = formatTable(report);
    const lines = table.split('\n');

    expect(lines[0]).toBe('GateTest IaC & CI Answer-Key Benchmark (GT-F.318)');
    expect(lines.find((l) => l.startsWith('terraform'))).toBe(
      [
        'terraform'.padEnd(15),
        'terraform'.padEnd(29),
        ' 4',
        ' 1',
        ' 0',
        ' 5',
        '0.8000',
        '1.0000',
        '0.3755',
        'SCORED',
      ].join(' | '),
    );
    expect(lines.find((l) => l.startsWith('ci '))).toBe(
      [
        'ci'.padEnd(15),
        'ciSecurity,bashSafety,shell'.padEnd(29),
        ' 0',
        ' 0',
        ' 2',
        ' 2',
        '   n/a',
        '0.0000',
        '   n/a',
        'SCORED',
      ].join(' | '),
    );
    expect(lines.find((l) => l.startsWith('TOTAL'))).toBe(
      [
        'TOTAL'.padEnd(15),
        '6 real modules'.padEnd(29),
        ' 4',
        ' 1',
        ' 2',
        ' 7',
        '0.8000',
        '0.6667',
        '0.3755',
        'SCORED',
      ].join(' | '),
    );
    expect(table).toContain('NOT CHECKED classes (1):');
    expect(table).toContain('  - helm: NOT CHECKED (no module claimed; items=2)');
    expect(table).toContain('External fixture suite: NOT CHECKED (no --fixture-dir provided)');
    expect(table).toContain('Note: Built-in pairs only.');
  });

  test('formats SCORED external suite using resolved dir when no reason is present', () => {
    const report = {
      milestone: 'GT-F.318',
      classes: {},
      totals: {
        tp: 0,
        fp: 0,
        fn: 0,
        tn: 0,
        precision: null,
        recall: null,
        precisionLowerBound: null,
      },
      notCheckedCount: 0,
      notCheckedClasses: [],
      externalSuite: {
        status: 'SCORED',
        dir: '/abs/path/fixtures',
      },
      evidenceNote: 'External suite scored.',
    };

    const table = formatTable(report);
    expect(table).toContain('NOT CHECKED classes (0):');
    expect(table).toContain('External fixture suite: SCORED (/abs/path/fixtures)');
    expect(table).toContain('Note: External suite scored.');
  });
});

describe('runBenchmark', () => {
  test('evaluates built-in answer key and marks externalSuite NOT CHECKED by default', async () => {
    const report = await runBenchmark();

    expect(report.milestone).toBe('GT-F.318');
    expect(Object.keys(report.classes).length).toBeGreaterThan(0);
    for (const entry of Object.values(report.classes)) {
      expect(Array.isArray(entry.modules)).toBe(true);
      expect(entry.tp).toBeGreaterThanOrEqual(0);
      expect(entry.fp).toBeGreaterThanOrEqual(0);
      expect(entry.fn).toBeGreaterThanOrEqual(0);
      expect(entry.tn).toBeGreaterThanOrEqual(0);
    }
    expect(report.totals.tp + report.totals.fp + report.totals.fn + report.totals.tn).toBeGreaterThan(0);
    expect(Array.isArray(report.notCheckedClasses)).toBe(true);
    expect(report.notCheckedCount).toBe(report.notCheckedClasses.length);
    expect(report.externalSuite.status).toBe('NOT CHECKED');
    expect(report.externalSuite.dir).toBeNull();
    expect(typeof report.externalSuite.reason).toBe('string');
    expect(report.externalSuite.reason.length).toBeGreaterThan(0);

    const rendered = formatTable(report);
    expect(rendered).toContain('GateTest IaC & CI Answer-Key Benchmark (GT-F.318)');
    expect(rendered).toContain('TOTAL');
    expect(rendered).toContain('External fixture suite: NOT CHECKED');
  });

  test('marks externalSuite NOT CHECKED when given a nonexistent fixture directory', async () => {
    const missingDir = path.join(
      os.tmpdir(),
      `gt-missing-fixtures-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    );
    const report = await runBenchmark({ fixtureDir: missingDir });

    expect(report.milestone).toBe('GT-F.318');
    expect(report.externalSuite.status).toBe('NOT CHECKED');
    expect(report.externalSuite.dir).toBe(missingDir);
    expect(typeof report.externalSuite.reason).toBe('string');
    expect(report.externalSuite.reason.length).toBeGreaterThan(0);
  });
});
