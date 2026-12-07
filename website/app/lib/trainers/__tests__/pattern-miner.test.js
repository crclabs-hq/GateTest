import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import patternMiner from '../pattern-miner.js';

const {
  mine,
  renderMarkdown,
  _topModulesByFixCount,
  _topRuleKeysByAttempts,
  _recurringSubjects,
  _underTestedModules,
  _claudeRatioByLayer,
  _mcpToolUsageStats,
  _splitFixtureAttempts,
  KNOWN_FIXTURE_RULE_KEYS,
} = patternMiner;

function writeJsonl(filePath, items) {
  const content = items
    .map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))
    .join('\n');
  fs.writeFileSync(filePath, content ? `${content}\n` : '', 'utf8');
}

describe('pattern-miner analysers', () => {
  test('_topModulesByFixCount ranks descending, handles unattributed records, and caps at 10', () => {
    const records = [];
    for (let i = 1; i <= 12; i += 1) {
      for (let j = 0; j < i; j += 1) {
        records.push({ module: `mod-${i}` });
      }
    }
    records.push({}, { module: '' });

    const top = _topModulesByFixCount(records);
    expect(top).toHaveLength(10);
    expect(top[0]).toEqual({ module: 'mod-12', count: 12 });
    expect(top[9]).toEqual({ module: 'mod-3', count: 3 });

    const withUnattributed = _topModulesByFixCount([{}, { module: 'alpha' }, { module: null }]);
    expect(withUnattributed).toEqual([
      { module: '(unattributed)', count: 2 },
      { module: 'alpha', count: 1 },
    ]);
  });

  test('_topRuleKeysByAttempts ranks descending, labels missing keys, and caps at 10', () => {
    const attempts = [];
    for (let i = 1; i <= 11; i += 1) {
      for (let j = 0; j < i; j += 1) {
        attempts.push({ issueRuleKey: `rule-${i}` });
      }
    }
    const top = _topRuleKeysByAttempts(attempts);
    expect(top).toHaveLength(10);
    expect(top[0]).toEqual({ ruleKey: 'rule-11', attempts: 11 });
    expect(top[9]).toEqual({ ruleKey: 'rule-2', attempts: 2 });

    const missingKey = _topRuleKeysByAttempts([{}, { issueRuleKey: 'sec/xss' }]);
    expect(missingKey).toEqual([
      { ruleKey: '(unspecified)', attempts: 1 },
      { ruleKey: 'sec/xss', attempts: 1 },
    ]);
  });

  test('_recurringSubjects groups normalized conventional-commit prefixes with >= 3 hits', () => {
    const fixes = [
      { subject: 'Fix(scanner): handle null response payload in route-a', commitSha: 'sha1' },
      { subject: 'fix(scanner): handle null response payload in route-b', commitSha: 'sha2' },
      { subject: 'FIX(SCANNER): HANDLE NULL RESPONSE PAYLOAD IN ROUTE-C', commitSha: 'sha3' },
      { subject: 'fix(scanner): handle null response payload in route-d', commitSha: 'sha4' },
      { subject: 'fix(scanner): handle null response payload in route-e', commitSha: 'sha5' },
      { subject: 'fix(scanner): handle null response payload in route-f', commitSha: 'sha6' },
      { subject: 'fix(auth): token expiry mismatch', commitSha: 'a1' },
      { subject: 'fix(auth): token expiry mismatch', commitSha: 'a2' },
      { subject: 'not a conventional commit message', commitSha: 'n1' },
      { subject: 'not a conventional commit message', commitSha: 'n2' },
      { subject: 'not a conventional commit message', commitSha: 'n3' },
      { subject: 42, commitSha: 'bad' },
    ];

    const result = _recurringSubjects(fixes);
    expect(result).toHaveLength(1);
    expect(result[0]).toEqual({
      pattern: 'fix(scanner): handle null response payload i',
      hits: 6,
      sampleShas: ['sha1', 'sha2', 'sha3', 'sha4', 'sha5'],
    });
  });

  test('_underTestedModules flags modules with >= 3 fixes and < 1 test per fix', () => {
    const fixes = [
      { module: 'leaky', testsAdded: 0 },
      { module: 'leaky', testsAdded: 1 },
      { module: 'leaky', testsAdded: Number.NaN },
      { module: 'leaky' },
      { module: 'well-tested', testsAdded: 1 },
      { module: 'well-tested', testsAdded: 1 },
      { module: 'well-tested', testsAdded: 1 },
      { module: 'too-few', testsAdded: 0 },
      { module: 'too-few', testsAdded: 0 },
      { testsAdded: 0 },
      { testsAdded: 0 },
      { testsAdded: 2 },
    ];

    const result = _underTestedModules(fixes);
    expect(result).toEqual([
      { module: 'leaky', fixes: 4, tests: 1, testPerFix: 0.25 },
      { module: '(unattributed)', fixes: 3, tests: 2, testPerFix: 0.67 },
    ]);
  });

  test('_claudeRatioByLayer calculates layer shares and ignores unknown layers', () => {
    expect(_claudeRatioByLayer([])).toEqual({
      layers: {
        ast: { attempts: 0, successes: 0 },
        rule: { attempts: 0, successes: 0 },
        recipe: { attempts: 0, successes: 0 },
        claude: { attempts: 0, successes: 0 },
        null: { attempts: 0, successes: 0 },
      },
      total: 0,
      claudeShare: 0,
      deterministicShare: 0,
    });

    const stats = _claudeRatioByLayer([
      { layer: 'ast', success: true },
      { layer: 'rule', success: false },
      { layer: 'recipe', success: true },
      { layer: 'claude', success: true },
      { layer: 'claude', success: false },
      { layer: 'claude', success: true },
      { layer: null, success: false },
      { layer: undefined, success: false },
      { layer: 'nonexistent-layer', success: true },
    ]);

    expect(stats.total).toBe(8);
    expect(stats.layers.ast).toEqual({ attempts: 1, successes: 1 });
    expect(stats.layers.rule).toEqual({ attempts: 1, successes: 0 });
    expect(stats.layers.recipe).toEqual({ attempts: 1, successes: 1 });
    expect(stats.layers.claude).toEqual({ attempts: 3, successes: 2 });
    expect(stats.layers.null).toEqual({ attempts: 2, successes: 0 });
    expect(stats.claudeShare).toBe(0.375);
    expect(stats.deterministicShare).toBe(0.375);
  });

  test('_mcpToolUsageStats computes metrics, neverCalled free tools, and excludes pure gate denials from highFailTools', () => {
    const empty = _mcpToolUsageStats([]);
    expect(empty.totalCalls).toBe(0);
    expect(empty.tools).toEqual([]);
    expect(empty.neverCalled).toEqual([
      'scan_local',
      'scan_url',
      'check_health',
      'list_modules',
      'get_badge',
    ]);
    expect(empty.highFailTools).toEqual([]);

    const usage = _mcpToolUsageStats([
      { tool: 'scan_local', success: true, latencyMs: 100 },
      { tool: 'scan_local', success: true, latencyMs: 200 },
      { tool: 'broken_tool', success: false, latencyMs: 50 },
      { tool: 'broken_tool', success: false, latencyMs: 70 },
      { tool: 'broken_tool', success: true, latencyMs: 90 },
      { tool: 'gated_tool', success: false, reason: 'gate_denied', latencyMs: 10 },
      { tool: 'gated_tool', success: false, reason: 'gate_denied', latencyMs: 10 },
      { tool: 'gated_tool', success: false, reason: 'gate_denied', latencyMs: 10 },
      { tool: 'low_volume_fail', success: false, latencyMs: 10 },
      { tool: 'low_volume_fail', success: false, latencyMs: 10 },
    ]);

    expect(usage.totalCalls).toBe(10);
    expect(usage.neverCalled).toEqual(['scan_url', 'check_health', 'list_modules', 'get_badge']);
    expect(usage.highFailTools.map((t) => t.tool)).toEqual(['broken_tool']);

    const scanLocal = usage.tools.find((t) => t.tool === 'scan_local');
    expect(scanLocal).toEqual({
      tool: 'scan_local',
      calls: 2,
      successRate: 1,
      avgLatencyMs: 150,
      gatedDenials: 0,
    });

    const gatedTool = usage.tools.find((t) => t.tool === 'gated_tool');
    expect(gatedTool.gatedDenials).toBe(3);
    expect(gatedTool.successRate).toBe(0);
  });
});

describe('mine() and renderMarkdown()', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pattern-miner-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('missing inputs never throw and report all three stores as NOT CHECKED', async () => {
    const opts = {
      sessionFixPath: path.join(tmpDir, 'missing-session.jsonl'),
      fixAttemptPath: path.join(tmpDir, 'missing-attempts.jsonl'),
      mcpTelemetryPath: path.join(tmpDir, 'missing-mcp.jsonl'),
    };

    const report = await mine(opts);
    expect(report.inputs).toEqual({
      sessionFixCount: 0,
      fixAttemptCount: 0,
      mcpEventCount: 0,
    });
    expect(report.notChecked.map((n) => n.input)).toEqual([
      'session-fixes',
      'fix-attempts',
      'mcp-telemetry',
    ]);
    for (const entry of report.notChecked) {
      expect(entry.reason).toContain('does not exist');
    }
    expect(report.recommendations).toEqual([]);
    expect(report.fixtureRecordsExcluded.count).toBe(0);

    const md = renderMarkdown(report);
    expect(md).toContain('# Flywheel Pattern Miner — Nightly Report');
    expect(md).toContain('_No actionable patterns yet. Continue capturing._');
    expect(md).toContain('_NOT CHECKED: the session-fixes input is listed above._');
    expect(md).toContain('_NOT CHECKED: the fix-attempts input is listed above._');
    expect(md).toContain('_NOT CHECKED: the mcp-telemetry input is listed above._');
    expect(md).not.toContain('Excluded:');
  });

  test('empty or malformed JSONL files are reported NOT CHECKED while valid lines survive corruption', async () => {
    const sessionFixPath = path.join(tmpDir, 'session-fixes.jsonl');
    const fixAttemptPath = path.join(tmpDir, 'fix-attempts.jsonl');
    const mcpTelemetryPath = path.join(tmpDir, 'mcp-telemetry.jsonl');

    writeJsonl(sessionFixPath, [
      '',
      '{not valid json',
      '123',
      '"just a string"',
      'null',
      { module: 'core', subject: 'fix(core): parse edge case', testsAdded: 1, commitSha: 'c1' },
    ]);
    writeJsonl(fixAttemptPath, ['', '   ', '{broken']);
    fs.writeFileSync(mcpTelemetryPath, '', 'utf8');

    const report = await mine({ sessionFixPath, fixAttemptPath, mcpTelemetryPath });
    expect(report.inputs).toEqual({
      sessionFixCount: 1,
      fixAttemptCount: 0,
      mcpEventCount: 0,
    });
    expect(report.notChecked.map((n) => n.input)).toEqual(['fix-attempts', 'mcp-telemetry']);
    for (const entry of report.notChecked) {
      expect(entry.reason).toContain('is empty (no parseable records)');
    }
  });

  test('control pair: fixture-polluted fix-attempts excludes fixture keys, marks NOT CHECKED, and suppresses flywheel-not-maturing', async () => {
    const fixtureKeys = Array.from(KNOWN_FIXTURE_RULE_KEYS);
    expect(fixtureKeys.length).toBeGreaterThan(0);
    const fixtureKey = fixtureKeys[0];

    const sessionFixPath = path.join(tmpDir, 'session-fixes.jsonl');
    const mcpTelemetryPath = path.join(tmpDir, 'mcp-telemetry.jsonl');
    writeJsonl(sessionFixPath, [{ module: 'auth', subject: 'fix(auth): check token', testsAdded: 2, commitSha: 's1' }]);
    writeJsonl(mcpTelemetryPath, [
      { tool: 'scan_local', success: true, latencyMs: 25 },
      { tool: 'scan_url', success: true, latencyMs: 25 },
      { tool: 'check_health', success: true, latencyMs: 10 },
      { tool: 'list_modules', success: true, latencyMs: 10 },
      { tool: 'get_badge', success: true, latencyMs: 10 },
    ]);

    const realAttempts = Array.from({ length: 55 }, () => ({
      issueRuleKey: 'security/sql-injection',
      layer: 'claude',
      success: true,
    }));

    // Polluted store: same 55 real attempts + 2 records under a known test-fixture rule key
    const pollutedPath = path.join(tmpDir, 'fix-attempts-polluted.jsonl');
    writeJsonl(pollutedPath, [
      ...realAttempts,
      { issueRuleKey: fixtureKey, layer: 'claude', success: true },
      { issueRuleKey: fixtureKey, layer: 'rule', success: false },
    ]);

    const splitCheck = _splitFixtureAttempts([
      ...realAttempts,
      { issueRuleKey: fixtureKey, layer: 'claude', success: true },
    ]);
    expect(splitCheck.kept).toHaveLength(55);
    expect(splitCheck.fixtureRecordsExcluded.count).toBe(1);
    expect(splitCheck.fixtureRecordsExcluded.keys[fixtureKey]).toBe(1);

    const pollutedReport = await mine({
      sessionFixPath,
      fixAttemptPath: pollutedPath,
      mcpTelemetryPath,
    });

    expect(pollutedReport.inputs.fixAttemptCount).toBe(55);
    expect(pollutedReport.fixtureRecordsExcluded.count).toBe(2);
    expect(pollutedReport.fixtureRecordsExcluded.keys[fixtureKey]).toBe(2);
    expect(pollutedReport.topRuleKeysByAttempts).toEqual([
      { ruleKey: 'security/sql-injection', attempts: 55 },
    ]);
    expect(pollutedReport.layerStats.total).toBe(55);

    const fixAttemptsNotChecked = pollutedReport.notChecked.filter((n) => n.input === 'fix-attempts');
    expect(fixAttemptsNotChecked).toHaveLength(1);
    expect(fixAttemptsNotChecked[0].reason).toContain(`2 record(s) under test-fixture rule keys (${fixtureKey} 2)`);
    expect(fixAttemptsNotChecked[0].reason).toContain('not production data');
    expect(pollutedReport.recommendations.find((r) => r.kind === 'flywheel-not-maturing')).toBeUndefined();

    const pollutedMd = renderMarkdown(pollutedReport);
    expect(pollutedMd).toContain('Excluded: 2 fix-attempt record(s) under known test-fixture rule keys.');
    expect(pollutedMd).toContain('_NOT CHECKED: the fix-attempts input is listed above._');
    expect(pollutedMd).toContain('| `security/sql-injection` | 55 |');

    // Clean control store: identical 55 real attempts with zero fixture records
    const cleanPath = path.join(tmpDir, 'fix-attempts-clean.jsonl');
    writeJsonl(cleanPath, realAttempts);

    const cleanReport = await mine({
      sessionFixPath,
      fixAttemptPath: cleanPath,
      mcpTelemetryPath,
    });

    expect(cleanReport.inputs.fixAttemptCount).toBe(55);
    expect(cleanReport.fixtureRecordsExcluded.count).toBe(0);
    expect(cleanReport.notChecked).toEqual([]);
    const maturityRec = cleanReport.recommendations.find((r) => r.kind === 'flywheel-not-maturing');
    expect(maturityRec).toBeDefined();
    expect(maturityRec.reason).toContain('100.0%');

    const cleanMd = renderMarkdown(cleanReport);
    expect(cleanMd).not.toContain('Excluded:');
    expect(cleanMd).not.toContain('_NOT CHECKED:');
    expect(cleanMd).toContain('_No recurring patterns yet._');
    expect(cleanMd).toContain('_All modules are at ≥1 test added per fix on average._');
    expect(cleanMd).not.toContain('**Never called (free tools):**');
  });

  test('mine() generates module, recipe, test-gap, and MCP recommendations and renders them in markdown', async () => {
    const sessionFixPath = path.join(tmpDir, 'session-fixes.jsonl');
    const fixAttemptPath = path.join(tmpDir, 'fix-attempts.jsonl');
    const mcpTelemetryPath = path.join(tmpDir, 'mcp-telemetry.jsonl');

    writeJsonl(sessionFixPath, [
      { module: 'router', subject: 'fix(router): normalize trailing slash on mount', testsAdded: 0, commitSha: 'r1' },
      { module: 'router', subject: 'fix(router): normalize trailing slash on redirect', testsAdded: 0, commitSha: 'r2' },
      { module: 'router', subject: 'fix(router): normalize trailing slash on static', testsAdded: 1, commitSha: 'r3' },
      { module: 'router', subject: 'fix(router): guard missing query string', testsAdded: 0, commitSha: 'r4' },
      { module: 'router', subject: 'fix(router): clamp timeout value', testsAdded: 1, commitSha: 'r5' },
    ]);
    writeJsonl(fixAttemptPath, [
      { issueRuleKey: 'quality/no-empty-catch', layer: 'ast', success: true },
      { issueRuleKey: 'quality/no-empty-catch', layer: 'rule', success: true },
    ]);
    writeJsonl(mcpTelemetryPath, [
      { tool: 'scan_local', success: true, latencyMs: 40 },
      { tool: 'flaky_tool', success: false, latencyMs: 120 },
      { tool: 'flaky_tool', success: false, latencyMs: 140 },
      { tool: 'flaky_tool', success: false, latencyMs: 160 },
    ]);

    const report = await mine({ sessionFixPath, fixAttemptPath, mcpTelemetryPath });
    const kinds = report.recommendations.map((r) => r.kind);
    expect(kinds).toContain('investigate-module');
    expect(kinds).toContain('candidate-recipe');
    expect(kinds).toContain('regression-test-gap');
    expect(kinds).toContain('mcp-never-called');
    expect(kinds).toContain('mcp-high-fail');
    expect(kinds).not.toContain('flywheel-not-maturing');

    const md = renderMarkdown(report);
    expect(md).toContain('**investigate-module** — `router`');
    expect(md).toContain('**candidate-recipe**');
    expect(md).toContain('**regression-test-gap** — `router`');
    expect(md).toContain('**mcp-never-called**');
    expect(md).toContain('**mcp-high-fail**');
    expect(md).toContain('| `router` | 5 |');
    expect(md).toContain('| `quality/no-empty-catch` | 2 |');
    expect(md).toContain('**Never called (free tools):** `scan_url`, `check_health`, `list_modules`, `get_badge`');
  });
});
