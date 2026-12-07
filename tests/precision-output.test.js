'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, test, expect, afterEach, mock, spyOn } = require('bun:test');

const verdictsLib = require('../scripts/corpus-verdicts');
const {
  verdictCliArgs,
  resolvePrecisionVerdictMode,
  resolveDefaultPrecisionVerdictGate,
  formatPrecisionBannerSuffix,
  loadRuleStandingLedger,
  buildPrecisionOutput,
  buildShardPayload,
} = require('../scripts/lib/precision-output');

const activeSpies = [];
const tempDirs = [];

function trackSpy(target, method) {
  const spy = spyOn(target, method);
  activeSpies.push(spy);
  return spy;
}

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'precision-output-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (activeSpies.length > 0) {
    activeSpies.pop().mockRestore();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('verdictCliArgs', () => {
  test('returns an empty array when omitted or no flags are enabled', () => {
    expect(verdictCliArgs()).toEqual([]);
    expect(verdictCliArgs({})).toEqual([]);
    expect(verdictCliArgs({ requireVerdicts: false, noRequireVerdicts: false })).toEqual([]);
  });

  test('emits --require-verdicts and --no-require-verdicts flags as requested', () => {
    expect(verdictCliArgs({ requireVerdicts: true })).toEqual(['--require-verdicts']);
    expect(verdictCliArgs({ noRequireVerdicts: true })).toEqual(['--no-require-verdicts']);
    expect(verdictCliArgs({ requireVerdicts: true, noRequireVerdicts: true })).toEqual([
      '--require-verdicts',
      '--no-require-verdicts',
    ]);
  });
});

describe('resolvePrecisionVerdictMode', () => {
  test('loads coverage from disk when verdictsDoc is omitted and corpusDir is provided', () => {
    const fakeCoverage = { status: 'NOT CHECKED', reason: 'missing verdicts.json' };
    const fakeMode = { enabled: false, source: 'default', status: 'NOT CHECKED' };
    const loadSpy = trackSpy(verdictsLib, 'loadCorpusVerdictCoverage').mockReturnValue(fakeCoverage);
    const modeSpy = trackSpy(verdictsLib, 'resolveRequireVerdictsMode').mockReturnValue(fakeMode);
    const gateSpy = trackSpy(verdictsLib, 'evaluateCoverageForGate');

    const result = resolvePrecisionVerdictMode({ repos: [] }, null, { requireVerdicts: true }, '/tmp/corpus');

    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(loadSpy).toHaveBeenCalledWith('/tmp/corpus');
    expect(modeSpy).toHaveBeenCalledTimes(1);
    expect(modeSpy).toHaveBeenCalledWith(['--require-verdicts'], fakeCoverage);
    expect(gateSpy).not.toHaveBeenCalled();
    expect(result).toEqual({ coverage: fakeCoverage, mode: fakeMode });
  });

  test('evaluates in-memory manifest and verdictsDoc via evaluateCoverageForGate', () => {
    const manifest = { repos: [{ name: 'repo-a' }] };
    const verdictsDoc = { verdicts: { 'repo-a': { status: 'verified' } } };
    const fakeGate = {
      coverage: { status: 'PASSED', judgedCount: 1, totalCount: 1 },
      mode: { enabled: true, source: 'cli-flag', status: 'PASSED' },
    };
    const loadSpy = trackSpy(verdictsLib, 'loadCorpusVerdictCoverage');
    const gateSpy = trackSpy(verdictsLib, 'evaluateCoverageForGate').mockReturnValue(fakeGate);

    const result = resolvePrecisionVerdictMode(manifest, verdictsDoc, { noRequireVerdicts: true }, '/tmp/corpus');

    expect(loadSpy).not.toHaveBeenCalled();
    expect(gateSpy).toHaveBeenCalledTimes(1);
    expect(gateSpy).toHaveBeenCalledWith(manifest, verdictsDoc, ['--no-require-verdicts']);
    expect(result).toBe(fakeGate);
  });
});

describe('resolveDefaultPrecisionVerdictGate', () => {
  test('enforces --require-verdicts by default and passes when all repos are judged', () => {
    const coverage = {
      status: 'PASSED',
      judgedCount: 20,
      totalCount: 20,
      missingRepos: [],
      invalidVerdicts: [],
    };
    const baseMode = { enabled: false, source: 'default', status: 'PASSED', reason: 'not enforced' };
    trackSpy(verdictsLib, 'evaluateCorpusVerdictCoverage').mockReturnValue(coverage);
    trackSpy(verdictsLib, 'resolveRequireVerdictsMode').mockReturnValue(baseMode);

    const result = resolveDefaultPrecisionVerdictGate({ repos: [] }, { verdicts: {} });

    expect(result.coverage).toBe(coverage);
    expect(result.failures).toEqual([]);
    expect(result.mode).toEqual({
      ...baseMode,
      enabled: true,
      source: 'default-on',
      status: 'PASSED',
      reason: 'all corpus repos have verified verdicts under --require-verdicts (default ON)',
    });
  });

  test('preserves already-enabled baseMode when PASSED with explicit --require-verdicts', () => {
    const coverage = {
      status: 'PASSED',
      judgedCount: 20,
      totalCount: 20,
      missingRepos: [],
      invalidVerdicts: [],
    };
    const baseMode = { enabled: true, source: 'cli-flag', status: 'PASSED', reason: 'explicit flag' };
    trackSpy(verdictsLib, 'evaluateCorpusVerdictCoverage').mockReturnValue(coverage);
    trackSpy(verdictsLib, 'resolveRequireVerdictsMode').mockReturnValue(baseMode);

    const result = resolveDefaultPrecisionVerdictGate({ repos: [] }, { verdicts: {} }, { requireVerdicts: true });

    expect(result.mode).toBe(baseMode);
    expect(result.failures).toEqual([]);
  });

  test('blocks and reports missing, invalid, and unknown repos when coverage is incomplete', () => {
    const coverage = {
      status: 'BLOCKED',
      judgedCount: 18,
      totalCount: 20,
      missingRepos: ['repo-a', 'repo-b'],
      invalidVerdicts: [{ repo: 'repo-c', reason: 'bad schema' }],
      extraVerdictRepos: ['ghost-repo'],
    };
    const baseMode = { enabled: false, source: 'default', status: 'NOT CHECKED', reason: 'opt-in' };
    trackSpy(verdictsLib, 'evaluateCorpusVerdictCoverage').mockReturnValue(coverage);
    trackSpy(verdictsLib, 'resolveRequireVerdictsMode').mockReturnValue(baseMode);

    const result = resolveDefaultPrecisionVerdictGate({ repos: [] }, { verdicts: {} }, null);

    expect(result.mode).toEqual({
      ...baseMode,
      enabled: true,
      source: 'default-on',
      status: 'BLOCKED',
      reason: 'enforced --require-verdicts (default ON) refuses silent bypass: 2 unjudged repo(s), 1 invalid verdict(s)',
    });
    expect(result.failures).toEqual([
      'corpus verdict coverage 18/20 (BLOCKED; --require-verdicts ON by default) — missing: repo-a, repo-b; 1 invalid verdict(s); 1 unknown repo(s)',
    ]);
  });

  test('fails with NOT CHECKED when coverage loaded from corpusDir cannot be read', () => {
    const coverage = { status: 'NOT CHECKED', reason: 'verdicts.json not found' };
    const baseMode = { enabled: false, source: 'default', status: 'NOT CHECKED' };
    const loadSpy = trackSpy(verdictsLib, 'loadCorpusVerdictCoverage').mockReturnValue(coverage);
    trackSpy(verdictsLib, 'resolveRequireVerdictsMode').mockReturnValue(baseMode);

    const result = resolveDefaultPrecisionVerdictGate(null, null, { requireVerdicts: true }, '/tmp/missing-corpus');

    expect(loadSpy).toHaveBeenCalledWith('/tmp/missing-corpus');
    expect(result.mode).toEqual({
      ...baseMode,
      enabled: true,
      source: 'cli-flag',
      status: 'NOT CHECKED',
    });
    expect(result.failures).toEqual([
      'corpus verdict coverage NOT CHECKED (--require-verdicts is ON by default): verdicts.json not found',
    ]);
  });

  test('allows explicit opt-out via --no-require-verdicts without adding failures', () => {
    const coverage = {
      status: 'BLOCKED',
      judgedCount: 10,
      totalCount: 20,
      missingRepos: ['repo-x'],
      invalidVerdicts: [],
    };
    const baseMode = { enabled: false, source: 'cli-opt-out', status: 'NOT CHECKED', reason: 'opted out' };
    trackSpy(verdictsLib, 'evaluateCorpusVerdictCoverage').mockReturnValue(coverage);
    trackSpy(verdictsLib, 'resolveRequireVerdictsMode').mockReturnValue(baseMode);

    const result = resolveDefaultPrecisionVerdictGate({ repos: [] }, { verdicts: {} }, { noRequireVerdicts: true });

    expect(result.coverage).toBe(coverage);
    expect(result.mode).toBe(baseMode);
    expect(result.failures).toEqual([]);
  });

  test('surfaces conflicting CLI flags as a BLOCKED failure', () => {
    const coverage = { status: 'PASSED', judgedCount: 20, totalCount: 20, missingRepos: [], invalidVerdicts: [] };
    const baseMode = {
      enabled: false,
      source: 'conflict',
      status: 'BLOCKED',
      reason: 'cannot pass both --require-verdicts and --no-require-verdicts',
    };
    trackSpy(verdictsLib, 'evaluateCorpusVerdictCoverage').mockReturnValue(coverage);
    trackSpy(verdictsLib, 'resolveRequireVerdictsMode').mockReturnValue(baseMode);

    const result = resolveDefaultPrecisionVerdictGate(
      { repos: [] },
      { verdicts: {} },
      { requireVerdicts: true, noRequireVerdicts: true },
    );

    expect(result.mode).toBe(baseMode);
    expect(result.failures).toEqual(['cannot pass both --require-verdicts and --no-require-verdicts']);
  });
});

describe('formatPrecisionBannerSuffix', () => {
  test('returns empty string when no shard, skipped repos, or NOT CHECKED verdict exist', () => {
    expect(formatPrecisionBannerSuffix()).toBe('');
    expect(formatPrecisionBannerSuffix({
      affectedPlan: { skipped: [] },
      verdictGate: { mode: { status: 'PASSED' } },
    })).toBe('');
  });

  test('formats shard info and prefers shard over skipped affected repos', () => {
    expect(formatPrecisionBannerSuffix({
      shard: { index: 2, of: 5 },
      affectedPlan: { skipped: ['repo-a', 'repo-b'] },
    })).toBe(', shard 2/5');
  });

  test('formats skipped unaffected repos and NOT CHECKED verdict suffix together', () => {
    expect(formatPrecisionBannerSuffix({
      affectedPlan: { skipped: ['repo-a', 'repo-b', 'repo-c'] },
      verdictGate: { mode: { status: 'NOT CHECKED' } },
    })).toBe('; 3 unaffected repo(s) NOT CHECKED; verdict coverage NOT CHECKED');
  });

  test('appends NOT CHECKED verdict suffix on its own or alongside shard info', () => {
    expect(formatPrecisionBannerSuffix({
      verdictGate: { mode: { status: 'NOT CHECKED' } },
    })).toBe('; verdict coverage NOT CHECKED');

    expect(formatPrecisionBannerSuffix({
      shard: { index: 1, of: 4 },
      verdictGate: { mode: { status: 'NOT CHECKED' } },
    })).toBe(', shard 1/4; verdict coverage NOT CHECKED');
  });
});

describe('loadRuleStandingLedger', () => {
  test('parses website/app/data/rule-standing.json when present and valid', () => {
    const rootDir = makeTempDir();
    const ledgerDir = path.join(rootDir, 'website', 'app', 'data');
    fs.mkdirSync(ledgerDir, { recursive: true });
    const payload = { version: 1, rules: [{ id: 'rule-1', standing: 'verified' }] };
    fs.writeFileSync(path.join(ledgerDir, 'rule-standing.json'), JSON.stringify(payload), 'utf8');

    expect(loadRuleStandingLedger(rootDir)).toEqual(payload);
  });

  test('returns _loadError when the ledger file is missing', () => {
    const rootDir = makeTempDir();
    const result = loadRuleStandingLedger(rootDir);

    expect(typeof result._loadError).toBe('string');
    expect(result._loadError.length).toBeGreaterThan(0);
  });

  test('returns _loadError when the ledger file contains invalid JSON', () => {
    const rootDir = makeTempDir();
    const ledgerDir = path.join(rootDir, 'website', 'app', 'data');
    fs.mkdirSync(ledgerDir, { recursive: true });
    fs.writeFileSync(path.join(ledgerDir, 'rule-standing.json'), '{not-valid-json', 'utf8');

    const result = loadRuleStandingLedger(rootDir);

    expect(typeof result._loadError).toBe('string');
    expect(result._loadError.length).toBeGreaterThan(0);
  });
});

describe('buildPrecisionOutput', () => {
  test('assembles output payload with calibration and rule aggregation when all reports are readable', () => {
    const measured = [{ name: 'repo-a', findings: 0 }];
    const allFindings = [{ name: 'repo-a', findings: [] }, { name: 'repo-b', findings: [{ ruleId: 'r1' }] }];
    const manifest = { repos: [{ name: 'repo-a' }, { name: 'repo-b' }] };
    const controlPairCounts = mock(() => ({ r1: 2 }));
    const aggregateRulesByCorpus = mock(() => [{ ruleId: 'r1', count: 1, controlPairs: 2 }]);
    const calibrate = mock(() => ({ threshold: 0.85, buckets: [] }));

    const { out, standing, honestyAudit } = buildPrecisionOutput({
      measured,
      allFindings,
      manifest,
      engineVersion: '1.2.3',
      engineCommit: 'abc1234',
      standingLedger: null,
      testsDir: '/repo/tests',
      generatedAt: '2026-01-02T03:04:05.000Z',
      aggregateRulesByCorpus,
      controlPairCounts,
      calibrate,
      blockThreshold: 0.85,
    });

    expect(controlPairCounts).toHaveBeenCalledWith('/repo/tests');
    expect(aggregateRulesByCorpus).toHaveBeenCalledWith(allFindings, manifest, { r1: 2 });
    expect(calibrate).toHaveBeenCalledWith({ repos: allFindings, threshold: 0.85 });
    expect(out.generatedAt).toBe('2026-01-02T03:04:05.000Z');
    expect(out.source).toBe('scripts/real-world-precision.js');
    expect(out.engineVersion).toBe('1.2.3');
    expect(out.engineCommit).toBe('abc1234');
    expect(out.repos).toBe(measured);
    expect(out.rules).toEqual([{ ruleId: 'r1', count: 1, controlPairs: 2 }]);
    expect(out.calibration).toEqual({ threshold: 0.85, buckets: [] });
    expect(out.calibrationNote).toContain('0.85');
    expect(out.standing).toBe(standing);
    expect(out.honestyAudit).toBe(honestyAudit);
    expect(typeof honestyAudit.status).toBe('string');
  });

  test('skips calibration when any report lacks a readable findings array and treats _loadError ledger as null', () => {
    const calibrate = mock(() => ({ shouldNotRun: true }));
    const baseArgs = {
      measured: [{ name: 'repo-a' }],
      allFindings: [{ name: 'repo-a', findings: [] }, { name: 'repo-b', findings: null }],
      manifest: { repos: [] },
      engineVersion: '1.2.3',
      engineCommit: 'def5678',
      testsDir: '/repo/tests',
      generatedAt: '2026-01-02T03:04:05.000Z',
      aggregateRulesByCorpus: () => [],
      controlPairCounts: () => ({}),
      calibrate,
      blockThreshold: 0.8,
    };

    const withLoadError = buildPrecisionOutput({
      ...baseArgs,
      standingLedger: { _loadError: 'ENOENT: missing ledger' },
    });
    const withNullLedger = buildPrecisionOutput({
      ...baseArgs,
      standingLedger: null,
    });

    expect(calibrate).not.toHaveBeenCalled();
    expect(withLoadError.out.calibration).toBeNull();
    expect(withLoadError.out.calibrationNote).toBe('Not measured: a JSON report could not be read on this run.');
    expect(withLoadError.standing).toEqual(withNullLedger.standing);
    expect(withLoadError.honestyAudit).toEqual(withNullLedger.honestyAudit);
  });
});

describe('buildShardPayload', () => {
  test('marks shard complete when all expected repos are either measured or explicitly unmeasurable', () => {
    const payload = buildShardPayload({
      engineVersion: '2.0.0',
      engineCommit: '1122334',
      shard: { index: 1, of: 4, extraIgnored: true },
      repos: [{ name: 'repo-a' }, { name: 'repo-b' }],
      measured: [{ name: 'repo-a', findings: 0 }],
      failures: ['repo-b could not be measured: clone timed out'],
    });

    expect(payload.source).toBe('scripts/real-world-precision.js');
    expect(payload.engineVersion).toBe('2.0.0');
    expect(payload.engineCommit).toBe('1122334');
    expect(payload.shard).toEqual({ index: 1, of: 4 });
    expect(payload.expected).toEqual(['repo-a', 'repo-b']);
    expect(payload.repos).toEqual([{ name: 'repo-a', findings: 0 }]);
    expect(payload.failures).toEqual(['repo-b could not be measured: clone timed out']);
    expect(payload.complete).toBe(true);
    expect(Number.isNaN(Date.parse(payload.generatedAt))).toBe(false);
  });

  test('marks shard incomplete when a repo is missing without a could-not-be-measured failure', () => {
    const payload = buildShardPayload({
      engineVersion: '2.0.0',
      engineCommit: '1122334',
      shard: { index: 2, of: 4 },
      repos: [{ name: 'repo-a' }, { name: 'repo-b' }],
      measured: [{ name: 'repo-a', findings: 0 }],
      failures: ['repo-a exceeded ceiling'],
    });

    expect(payload.complete).toBe(false);
  });
});
