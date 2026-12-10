'use strict';

const { describe, test, expect, beforeEach, afterEach } = require('bun:test');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const baseline = require('../core/baseline');

let root;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gt-baseline-')));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function finding(overrides = {}) {
  return { name: 'empty-catch', file: 'src/a.js', passed: false, severity: 'error', ...overrides };
}

function resultsOf(module, ...checks) {
  return [{ module, checks }];
}

function writeBaseline(payload) {
  const file = baseline.baselinePath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof payload === 'string' ? payload : JSON.stringify(payload));
}

describe('fingerprints', () => {
  test('legacy fingerprint strips numeric segments and normalises case and path', () => {
    expect(baseline.fingerprint('Mod', 'Rule: 12 :Thing:4', './Src/A.js')).toBe('mod::rule:thing::src/a.js');
  });

  test('legacy fingerprint makes an absolute in-repo path relative', () => {
    const absolute = path.join(root, 'src', 'a.js');
    expect(baseline.fingerprint('m', 'rule', absolute, root)).toBe('m::rule::src/a.js');
  });

  test('stable fingerprint ignores line and column shifts', () => {
    const before = baseline.stableFingerprint('m', { name: 'empty-catch:12:3' }, 'src/a.js', root);
    const after = baseline.stableFingerprint('m', { name: 'empty-catch:90:7' }, 'src/a.js', root);
    expect(after).toBe(before);
  });

  test('stable fingerprint keeps different rules and files separate', () => {
    const first = baseline.stableFingerprint('m', 'alpha-rule', 'src/a.js', root);
    expect(baseline.stableFingerprint('m', 'beta-rule', 'src/a.js', root)).not.toBe(first);
    expect(baseline.stableFingerprint('m', 'alpha-rule', 'src/b.js', root)).not.toBe(first);
  });
});

describe('instanceCount', () => {
  test('counts aggregated details and defaults to one', () => {
    expect(baseline.instanceCount({ details: ['x', 'y', 'z'] })).toBe(3);
    expect(baseline.instanceCount({ details: [] })).toBe(1);
    expect(baseline.instanceCount({})).toBe(1);
    expect(baseline.instanceCount(null)).toBe(1);
  });
});

describe('capture and load', () => {
  test('captures only unsuppressed failing errors and warnings', () => {
    const captured = baseline.capture(
      resultsOf(
        'errorSwallow',
        finding(),
        finding(),
        finding({ name: 'warn-rule', severity: 'warning' }),
        finding({ name: 'info-rule', severity: 'info' }),
        finding({ name: 'passed-rule', passed: true }),
        finding({ name: 'ignored-rule', suppressed: true })
      ),
      root
    );

    expect(captured.path).toBe(path.join(root, '.gatetest', baseline.BASELINE_FILENAME));
    expect(captured.count).toBe(2);
    expect(captured.byModule).toEqual({ errorSwallow: 2 });

    const data = JSON.parse(fs.readFileSync(captured.path, 'utf-8'));
    expect(data.version).toBe(baseline.BASELINE_VERSION);
    expect(data.identity).toBe('rule-identity');
    expect(Object.values(data.stableFingerprints).map((e) => e.count).sort()).toEqual([1, 2]);
  });

  test('grandfathers only as many findings as were captured', () => {
    baseline.capture(resultsOf('errorSwallow', finding()), root);
    const matcher = baseline.load(root);

    expect(matcher.has('errorSwallow', finding(), 'src/a.js')).toBe(true);
    expect(matcher.has('errorSwallow', finding(), 'src/a.js')).toBe(false);
    expect(matcher.carriedCount()).toBe(1);
    expect(matcher.carriedSummary()).toEqual({
      total: 1,
      byModule: { errorSwallow: 1 },
      baselinePath: baseline.baselinePath(root),
    });
    expect(baseline.load(root).has('errorSwallow', finding(), 'src/a.js')).toBe(true);
  });

  test('a refused oversized check does not consume the allowance', () => {
    baseline.capture(resultsOf('secrets', finding({ details: [1, 2] })), root);
    const matcher = baseline.load(root);

    expect(matcher.has('secrets', finding(), 'src/a.js', 3)).toBe(false);
    expect(matcher.has('secrets', finding(), 'src/a.js', 2)).toBe(true);
  });

  test('reads a legacy v1 baseline', () => {
    writeBaseline({ version: 1, fingerprints: { 'secrets::aws-key::src/a.js': { count: 1 } } });
    const matcher = baseline.load(root);

    expect(matcher.identity).toBe('legacy-fingerprint');
    expect(matcher.version).toBe(1);
    expect(matcher.count).toBe(1);
    expect(matcher.has('secrets', 'aws-key:14', 'src/a.js')).toBe(true);
  });

  test('absent or corrupt files give an inert matcher', () => {
    expect(baseline.load(root).isEmpty).toBe(true);
    writeBaseline('{not json');
    const matcher = baseline.load(root);
    expect(matcher.isEmpty).toBe(true);
    expect(matcher.has('m', 'rule', 'src/a.js')).toBe(false);
  });
});

describe('applying a baseline', () => {
  test('applyToCheck marks a matched check as carried', () => {
    const check = finding();
    expect(baseline.applyToCheck('m', check, { has: () => true })).toBe(true);
    expect(check).toMatchObject({ suppressed: true, suppressReason: 'baseline', carried: true });
  });

  test('applyToCheck leaves passed and already suppressed checks alone', () => {
    const matcher = { has: () => true };
    expect(baseline.applyToCheck('m', finding({ passed: true }), matcher)).toBe(false);
    expect(baseline.applyToCheck('m', finding({ suppressed: true }), matcher)).toBe(false);
    expect(baseline.applyToCheck('m', finding(), null)).toBe(false);
  });

  test('a new second finding still blocks', () => {
    baseline.capture(resultsOf('errorSwallow', finding()), root);
    const results = resultsOf('errorSwallow', finding(), finding());
    const summary = baseline.applyBaselineToResults(results, baseline.load(root), root);

    expect(summary.total).toBe(1);
    expect(summary.blocking).toBe(1);
    expect(summary.byModule).toEqual({ errorSwallow: 1 });
  });

  test('summarizeRun reports capture, active and inactive states', () => {
    const results = resultsOf('m', finding());
    const captured = baseline.summarizeRun(results, root, null, true, 0);
    expect(captured.baselineInfo.captured).toBe(1);

    const matcher = baseline.load(root);
    baseline.applyBaselineToResults(results, matcher, root);
    const active = baseline.summarizeRun(results, root, matcher, false, 1);
    expect(active.baselineInfo).toMatchObject({ active: true, suppressed: 1, carried: 1 });
    expect(active.carried.byModule).toEqual({ m: 1 });

    expect(baseline.summarizeRun(results, root, null, false, 0).baselineInfo).toBeNull();
  });
});

describe('diff-only blocking', () => {
  function git(...args) {
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
      { cwd: root, stdio: 'ignore' }
    );
  }

  function makePrRepo() {
    git('init');
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'old.js'), 'const a = 1;\n');
    git('add', '.');
    git('commit', '-m', 'base');
    git('branch', 'pr-base');
    fs.writeFileSync(path.join(root, 'src', 'new.js'), 'const b = 2;\n');
    git('add', '.');
    git('commit', '-m', 'change');
  }

  test('is inactive outside a PR run', () => {
    expect(baseline.loadDiffOnly(root, {})).toBeNull();
    expect(baseline.loadActive(root, {})).toBeNull();
  });

  test('GATETEST_BLOCK_ON_ALL opts out', () => {
    const env = { GATETEST_PR_BASE: 'pr-base', GATETEST_BLOCK_ON_ALL: '1' };
    expect(baseline.loadDiffOnly(root, env)).toBeNull();
  });

  test('an unresolvable base carries nothing and says NOT CHECKED', () => {
    const matcher = baseline.loadDiffOnly(root, { GATETEST_PR_BASE: 'no-such-ref' });

    expect(matcher.scopeStatus).toBe('not_checked');
    expect(matcher.note).toContain('NOT CHECKED');
    expect(matcher.has('m', finding({ line: 1 }), 'src/a.js')).toBe(false);
    expect(matcher.legacyBacklogCount()).toBe(0);
  });

  test('carries untouched findings once and blocks introduced ones', () => {
    makePrRepo();
    const matcher = baseline.loadDiffOnly(root, { GATETEST_PR_BASE: 'pr-base' });
    const legacy = finding({ file: 'src/old.js', line: 1 });
    const introduced = finding({ file: 'src/new.js', line: 1 });

    expect(matcher.scopeStatus).toBe('scoped');
    expect(matcher.has('m', legacy, legacy.file)).toBe(true);
    expect(matcher.has('m', legacy, legacy.file)).toBe(true);
    expect(matcher.has('m', introduced, introduced.file)).toBe(false);
    expect(matcher.legacyBacklogCount()).toBe(1);
  });
});
