/**
 * Pattern-miner trainer — reads the unified corpus (session-fixes, fix-attempts,
 * mcp-telemetry) and emits structured JSON + markdown reports of high-touch modules,
 * recurring fix signatures, under-tested modules, and flywheel maturity.
 * Resilience contract: never throws; missing or polluted inputs surface as NOT CHECKED.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');

const { telemetryDir } = require('../../../../src/core/telemetry-home.js');
const { KNOWN_FIXTURE_RULE_KEYS, splitFixtureAttempts } = require('../../../../src/core/fix-attempts-cleanup.js');
const { notCheckedLines, createWarnOnce, runTrainerCli } = require('./not-checked.js');
const { mdTable } = require('./trainer-io.js');

const defaultSessionFixPath = () => path.join(telemetryDir(), 'session-fixes.jsonl');
const defaultFixAttemptPath = () => path.join(telemetryDir(), 'telemetry', 'fix-attempts.jsonl');
const defaultMcpTelemetryPath = () => path.join(telemetryDir(), 'mcp-telemetry.jsonl');

const TOP_MODULES_LIMIT = 10;
const TOP_RULES_LIMIT = 10;
const RECURRING_PATTERN_MIN_HITS = 3;
const UNDER_TESTED_MIN_FIXES = 3;
const UNDER_TESTED_RATIO_THRESHOLD = 1.0;
const KNOWN_FREE_TOOLS = ['scan_local', 'scan_url', 'check_health', 'list_modules', 'get_badge'];

const warnOnce = createWarnOnce('pattern-miner');

function isReadable(filePath) {
  try {
    fs.accessSync(filePath, fs.constants.R_OK);
    return true;
  } catch { /* error-ok — missing → empty, and readInput() reports it NOT CHECKED */ }
  return false;
}

async function readJsonl(filePath) {
  const records = [];
  if (!isReadable(filePath)) return records;
  return await new Promise((resolve) => {
    let stream;
    try {
      stream = fs.createReadStream(filePath, { encoding: 'utf8', highWaterMark: 64 * 1024 });
    } catch (err) {
      warnOnce(`could not read ${filePath}: ${err.message}`);
      resolve(records);
      return;
    }
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line || !line.trim()) return;
      try {
        const rec = JSON.parse(line);
        if (rec && typeof rec === 'object') records.push(rec);
      } catch { /* error-ok — skip malformed */ }
    });
    rl.on('error', (err) => { warnOnce(`stream error on ${filePath}: ${err.message}`); resolve(records); });
    rl.on('close', () => resolve(records));
  });
}

async function readInput(input, filePath) {
  if (!isReadable(filePath)) {
    return { records: [], notChecked: { input, reason: `${filePath} does not exist, so nothing was read from it` } };
  }
  const records = await readJsonl(filePath);
  if (records.length === 0) {
    return { records, notChecked: { input, reason: `${filePath} is empty (no parseable records), so nothing was read from it` } };
  }
  return { records, notChecked: null };
}

function topCounts(records, keyFn, limit, mapFn) {
  const counts = new Map();
  for (const rec of records) {
    const k = keyFn(rec);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  return Array.from(counts.entries()).sort((a, b) => b[1] - a[1]).slice(0, limit).map(mapFn);
}

const topModulesByFixCount = (sessionFixes) =>
  topCounts(sessionFixes, (r) => r.module || '(unattributed)', TOP_MODULES_LIMIT, ([module, count]) => ({ module, count }));

const topRuleKeysByAttempts = (fixAttempts) =>
  topCounts(fixAttempts, (r) => r.issueRuleKey || '(unspecified)', TOP_RULES_LIMIT, ([ruleKey, attempts]) => ({ ruleKey, attempts }));

function recurringSubjects(sessionFixes) {
  const groups = new Map();
  for (const rec of sessionFixes) {
    if (typeof rec.subject !== 'string') continue;
    const m = /^([a-z]+(?:\([^)]+\))?:\s*)(.+)$/i.exec(rec.subject);
    if (!m) continue;
    const key = m[1].toLowerCase() + m[2].slice(0, 30).toLowerCase();
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(rec.commitSha);
  }
  return Array.from(groups.entries())
    .filter(([, shas]) => shas.length >= RECURRING_PATTERN_MIN_HITS)
    .map(([pattern, shas]) => ({ pattern, hits: shas.length, sampleShas: shas.slice(0, 5) }))
    .sort((a, b) => b.hits - a.hits);
}

function underTestedModules(sessionFixes) {
  const stats = new Map();
  for (const rec of sessionFixes) {
    const m = rec.module || '(unattributed)';
    const entry = stats.get(m) || { fixes: 0, tests: 0 };
    entry.fixes += 1;
    entry.tests += Number.isFinite(rec.testsAdded) ? rec.testsAdded : 0;
    stats.set(m, entry);
  }
  return Array.from(stats.entries())
    .filter(([, e]) => e.fixes >= UNDER_TESTED_MIN_FIXES && (e.tests / e.fixes) < UNDER_TESTED_RATIO_THRESHOLD)
    .map(([module, e]) => ({ module, fixes: e.fixes, tests: e.tests, testPerFix: Number((e.tests / e.fixes).toFixed(2)) }))
    .sort((a, b) => b.fixes - a.fixes);
}

function claudeRatioByLayer(fixAttempts) {
  const stats = { ast: { attempts: 0, successes: 0 }, rule: { attempts: 0, successes: 0 }, recipe: { attempts: 0, successes: 0 }, claude: { attempts: 0, successes: 0 }, null: { attempts: 0, successes: 0 } };
  for (const rec of fixAttempts) {
    const key = rec.layer === null || rec.layer === undefined ? 'null' : String(rec.layer);
    if (!stats[key]) continue;
    stats[key].attempts += 1;
    if (rec.success) stats[key].successes += 1;
  }
  const total = Object.values(stats).reduce((s, l) => s + l.attempts, 0);
  const claudeShare = total === 0 ? 0 : Number((stats.claude.attempts / total).toFixed(3));
  const deterministicShare = total === 0 ? 0 : Number(((stats.ast.attempts + stats.rule.attempts + stats.recipe.attempts) / total).toFixed(3));
  return { layers: stats, total, claudeShare, deterministicShare };
}

function mcpToolUsageStats(mcpEvents) {
  if (!mcpEvents.length) return { totalCalls: 0, tools: [], neverCalled: KNOWN_FREE_TOOLS.slice(), highFailTools: [] };
  const stats = new Map();
  for (const ev of mcpEvents) {
    const tool = ev.tool || '(unknown)';
    const entry = stats.get(tool) || { calls: 0, successes: 0, totalLatencyMs: 0, gatedDenials: 0 };
    entry.calls += 1;
    if (ev.success) entry.successes += 1;
    if (ev.reason === 'gate_denied') entry.gatedDenials += 1;
    entry.totalLatencyMs += ev.latencyMs || 0;
    stats.set(tool, entry);
  }
  const tools = Array.from(stats.entries())
    .map(([tool, e]) => ({
      tool,
      calls: e.calls,
      successRate: e.calls > 0 ? Number((e.successes / e.calls).toFixed(2)) : 0,
      avgLatencyMs: e.calls > 0 ? Math.round(e.totalLatencyMs / e.calls) : 0,
      gatedDenials: e.gatedDenials,
    }))
    .sort((a, b) => b.calls - a.calls);
  const calledTools = new Set(tools.map((t) => t.tool));
  return {
    totalCalls: mcpEvents.length,
    tools,
    neverCalled: KNOWN_FREE_TOOLS.filter((t) => !calledTools.has(t)),
    highFailTools: tools.filter((t) => t.calls >= 3 && t.successRate < 0.5 && t.gatedDenials < t.calls),
  };
}

async function mine(opts = {}) {
  const sessionFixPath = opts.sessionFixPath || defaultSessionFixPath();
  const fixAttemptPath = opts.fixAttemptPath || defaultFixAttemptPath();
  const mcpTelemetryPath = opts.mcpTelemetryPath || defaultMcpTelemetryPath();

  const [sessionIn, attemptIn, mcpIn] = await Promise.all([
    readInput('session-fixes', sessionFixPath),
    readInput('fix-attempts', fixAttemptPath),
    readInput('mcp-telemetry', mcpTelemetryPath),
  ]);
  const notChecked = [sessionIn.notChecked, attemptIn.notChecked, mcpIn.notChecked].filter(Boolean);
  const sessionFixes = sessionIn.records;
  const mcpEvents = mcpIn.records;
  const { kept: fixAttempts, fixtureRecordsExcluded } = splitFixtureAttempts(attemptIn.records);
  if (fixtureRecordsExcluded.count > 0) {
    const named = Object.entries(fixtureRecordsExcluded.keys).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} ${n}`).join(', ');
    notChecked.push({
      input: 'fix-attempts',
      reason: `${fixAttemptPath} holds ${fixtureRecordsExcluded.count} record(s) under test-fixture rule keys (${named}): the test suite wrote into this store. Those are excluded below, but the same test runs also wrote records under real-looking keys that cannot be told apart, so the rule-key and layer figures are not production data`,
    });
  }
  const fixAttemptsTrusted = !notChecked.some((n) => n.input === 'fix-attempts');

  const topModules = topModulesByFixCount(sessionFixes);
  const topRules = topRuleKeysByAttempts(fixAttempts);
  const recurring = recurringSubjects(sessionFixes);
  const underTested = underTestedModules(sessionFixes);
  const layerStats = claudeRatioByLayer(fixAttempts);
  const mcpUsage = mcpToolUsageStats(mcpEvents);

  const recommendations = [];
  for (const m of topModules.slice(0, 3)) {
    if (m.count >= 5) recommendations.push({ kind: 'investigate-module', module: m.module, reason: `${m.count} session-fixes recorded — high-touch module, candidate for refactor or rule split` });
  }
  for (const r of recurring.slice(0, 5)) {
    recommendations.push({ kind: 'candidate-recipe', pattern: r.pattern, hits: r.hits, reason: `${r.hits} commits with this signature — convert to deterministic recipe` });
  }
  for (const u of underTested.slice(0, 5)) {
    recommendations.push({ kind: 'regression-test-gap', module: u.module, reason: `${u.fixes} fixes / ${u.tests} tests added (${u.testPerFix}/fix) — lock down the pattern with a regression test` });
  }
  if (fixAttemptsTrusted && layerStats.total >= 50 && layerStats.claudeShare > 0.6) {
    recommendations.push({ kind: 'flywheel-not-maturing', reason: `Claude handles ${(layerStats.claudeShare * 100).toFixed(1)}% of fixes vs deterministic ${(layerStats.deterministicShare * 100).toFixed(1)}% — distill more recipes` });
  }
  if (mcpUsage.totalCalls > 0 && mcpUsage.neverCalled.length > 0) {
    recommendations.push({ kind: 'mcp-never-called', tools: mcpUsage.neverCalled, reason: `Free MCP tools never invoked: ${mcpUsage.neverCalled.join(', ')} — improve discoverability (prompts endpoint, description, /mcp page)` });
  }
  for (const t of mcpUsage.highFailTools) {
    recommendations.push({ kind: 'mcp-high-fail', tool: t.tool, reason: `MCP tool ${t.tool} has ${Math.round((1 - t.successRate) * 100)}% failure rate over ${t.calls} calls — investigate error path` });
  }

  return {
    generatedAt: new Date().toISOString(),
    inputs: { sessionFixCount: sessionFixes.length, fixAttemptCount: fixAttempts.length, mcpEventCount: mcpEvents.length },
    notChecked,
    fixtureRecordsExcluded,
    topModulesByFixCount: topModules,
    topRuleKeysByAttempts: topRules,
    recurringSubjects: recurring,
    underTestedModules: underTested,
    layerStats,
    mcpUsage,
    recommendations,
  };
}

function renderMarkdown(report) {
  const mcpNote = report.inputs.mcpEventCount != null ? `, ${report.inputs.mcpEventCount} MCP event(s)` : '';
  const fx = report.fixtureRecordsExcluded;
  const nc = new Set((report.notChecked || []).map((n) => n.input));
  const gap = (input) => `_NOT CHECKED: the ${input} input is listed above._`;
  const lines = [
    '# Flywheel Pattern Miner — Nightly Report', '', `_Generated ${report.generatedAt}_`, '',
    `Inputs: ${report.inputs.sessionFixCount} session-fix(es), ${report.inputs.fixAttemptCount} fix-attempt(s)${mcpNote}.`,
    ...(fx && fx.count > 0 ? [`Excluded: ${fx.count} fix-attempt record(s) under known test-fixture rule keys.`] : []),
    '', ...notCheckedLines(report.notChecked),
    '## Recommendations', '',
    ...(report.recommendations.length > 0
      ? report.recommendations.map((r) => `- ${r.module ? `**${r.kind}** — \`${r.module}\`` : `**${r.kind}**`}: ${r.reason}`)
      : ['_No actionable patterns yet. Continue capturing._']),
    '', '## Top modules by fix-count', '',
    ...(nc.has('session-fixes') ? [gap('session-fixes')]
      : report.topModulesByFixCount.length === 0 ? ['_None._']
      : mdTable(['Module', 'Fixes'], report.topModulesByFixCount.map((m) => [`\`${m.module}\``, m.count]))),
    '', '## Top rule keys by attempt count', '',
    ...(nc.has('fix-attempts') ? [gap('fix-attempts'), ''] : []),
    ...(report.topRuleKeysByAttempts.length === 0 ? ['_None._']
      : mdTable(['Rule key', 'Attempts'], report.topRuleKeysByAttempts.map((r) => [`\`${r.ruleKey}\``, r.attempts]))),
    '', '## Recurring subjects (recipe candidates)', '',
    ...(nc.has('session-fixes') ? [gap('session-fixes')]
      : report.recurringSubjects.length === 0 ? ['_No recurring patterns yet._']
      : mdTable(['Pattern (head)', 'Hits'], report.recurringSubjects.map((r) => [`\`${r.pattern}\``, r.hits]))),
    '', '## Under-tested modules (regression-test gaps)', '',
    ...(nc.has('session-fixes') ? [gap('session-fixes')]
      : report.underTestedModules.length === 0 ? ['_All modules are at ≥1 test added per fix on average._']
      : mdTable(['Module', 'Fixes', 'Tests added', 'Tests/fix'], report.underTestedModules.map((u) => [`\`${u.module}\``, u.fixes, u.tests, u.testPerFix]))),
    '', '## Flywheel maturity (Claude vs deterministic share)', '',
    ...(nc.has('fix-attempts') ? [gap('fix-attempts'), ''] : []),
    ...(report.layerStats.total === 0 ? ["_No fix attempts yet. The flywheel hasn't had a chance to mature._"]
      : [
        `- Total attempts: **${report.layerStats.total}**`,
        `- Claude share: **${(report.layerStats.claudeShare * 100).toFixed(1)}%**`,
        `- Deterministic share (ast + rule + recipe): **${(report.layerStats.deterministicShare * 100).toFixed(1)}%**`, '',
        ...mdTable(['Layer', 'Attempts', 'Successes'], Object.entries(report.layerStats.layers).map(([l, s]) => [l, s.attempts, s.successes])),
      ]),
    '',
  ];

  if (report.mcpUsage) {
    lines.push('## MCP tool usage (discoverability signal)', '');
    if (nc.has('mcp-telemetry')) {
      lines.push(gap('mcp-telemetry'));
    } else if (report.mcpUsage.totalCalls === 0) {
      lines.push('_No MCP tool calls recorded yet._');
    } else {
      lines.push(
        `Total calls: **${report.mcpUsage.totalCalls}**`, '',
        ...mdTable(['Tool', 'Calls', 'Success rate', 'Avg latency', 'Gate denials'],
          report.mcpUsage.tools.map((t) => [`\`${t.tool}\``, t.calls, `${(t.successRate * 100).toFixed(0)}%`, `${t.avgLatencyMs}ms`, t.gatedDenials])),
      );
      if (report.mcpUsage.neverCalled.length > 0) {
        lines.push('', `**Never called (free tools):** ${report.mcpUsage.neverCalled.map((t) => `\`${t}\``).join(', ')}`);
      }
    }
    lines.push('');
  }
  return lines.join('\n');
}

if (require.main === module) {
  runTrainerCli({ run: mine, renderMarkdown, latestFilename: 'pattern-miner-latest.json', warnOnce });
}

module.exports = {
  mine, renderMarkdown,
  _topModulesByFixCount: topModulesByFixCount,
  _topRuleKeysByAttempts: topRuleKeysByAttempts,
  _recurringSubjects: recurringSubjects,
  _underTestedModules: underTestedModules,
  _claudeRatioByLayer: claudeRatioByLayer,
  _mcpToolUsageStats: mcpToolUsageStats,
  _splitFixtureAttempts: splitFixtureAttempts,
  KNOWN_FIXTURE_RULE_KEYS,
};
