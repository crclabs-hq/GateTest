#!/usr/bin/env node
'use strict';

/**
 * Per-Agent MCP & Tool Diet Auditor CLI (GT-F.139).
 * Enforces minimal per-agent tool surfaces under `.claude/agents/` and reports
 * before/after session-start context token savings.
 *
 * Usage: node scripts/ops/agent-mcp-diet-check.js [--dir <path>] [--baseline-tools <n>] [--json]
 * Exit codes: 0 passed, 1 blocked, 2 not_checked.
 */

const path = require('node:path');
const {
  DEFAULT_TOKENS_PER_TOOL,
  auditAgentDirectory,
  estimateContextSavings,
} = require('../../src/core/agent-mcp-diet');

const DEFAULT_BASELINE_TOOLS = 24;

function parseArgs(argv) {
  const opts = {
    dir: path.resolve(process.cwd(), '.claude', 'agents'),
    baselineTools: DEFAULT_BASELINE_TOOLS,
    tokensPerTool: DEFAULT_TOKENS_PER_TOOL,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') { opts.json = true; continue; }
    const readVal = (flag) => (a === flag ? argv[++i] : a.slice(flag.length + 1));
    if (a === '--dir' || a.startsWith('--dir=')) {
      const val = readVal('--dir');
      if (!val || val.startsWith('-')) return { error: 'Missing value for --dir' };
      opts.dir = path.resolve(val);
      continue;
    }
    if (a === '--baseline-tools' || a.startsWith('--baseline-tools=')) {
      const val = Number(readVal('--baseline-tools'));
      if (!Number.isInteger(val) || val < 0) return { error: '--baseline-tools must be a non-negative integer' };
      opts.baselineTools = val;
      continue;
    }
    if (a === '--tokens-per-tool' || a.startsWith('--tokens-per-tool=')) {
      const val = Number(readVal('--tokens-per-tool'));
      if (!Number.isFinite(val) || val <= 0) return { error: '--tokens-per-tool must be a positive number' };
      opts.tokensPerTool = val;
      continue;
    }
    return { error: `Unknown argument: ${a}` };
  }
  return opts;
}

const exitCodeFor = (status) => (status === 'passed' ? 0 : status === 'blocked' ? 1 : 2);

function buildAuditReport(dir, { baselineTools = DEFAULT_BASELINE_TOOLS, tokensPerTool = DEFAULT_TOKENS_PER_TOOL } = {}) {
  const summary = auditAgentDirectory(dir);
  const perAgentSavings = summary.agents.map((agent) => ({
    name: agent.name,
    role: agent.role,
    status: agent.status,
    toolCount: agent.toolCount,
    mcpServerCount: agent.mcpServerCount,
    savings: agent.status === 'not_checked'
      ? null
      : estimateContextSavings({ beforeTools: baselineTools, afterTools: agent.toolCount, tokensPerTool }),
  }));
  const checkedAgents = summary.agents.filter((a) => a.status !== 'not_checked');
  const aggregateSavings = checkedAgents.length > 0
    ? estimateContextSavings({
        beforeTools: checkedAgents.length * baselineTools,
        afterTools: checkedAgents.reduce((sum, a) => sum + a.toolCount, 0),
        tokensPerTool,
      })
    : null;
  return { ...summary, baselineTools, tokensPerTool, perAgentSavings, aggregateSavings };
}

function formatReport(report) {
  const lines = [
    `agent-mcp-diet: ${report.status.toUpperCase()} (${report.passed}/${report.totalAgents} passed, ${report.blocked} blocked, ${report.notChecked} not_checked)`,
  ];
  if (report.reason) lines.push(`  reason: ${report.reason}`);
  for (const agent of report.agents) {
    const entry = report.perAgentSavings.find((s) => s.name === agent.name);
    const tokenNote = entry && entry.savings
      ? ` — ${entry.savings.afterTokens} tok (saved ${entry.savings.savedTokens} tok / ${entry.savings.reductionPct}% vs ${report.baselineTools}-tool baseline)`
      : '';
    lines.push(`  - ${agent.name || '(unknown)'} [${agent.role}]: ${agent.status} (${agent.toolCount} tools, ${agent.mcpServerCount} mcpServers)${tokenNote}`);
    for (const v of agent.violations || []) {
      lines.push(`      * [${v.ruleId}] ${v.subject}: ${v.message}`);
    }
  }
  if (report.aggregateSavings) {
    const a = report.aggregateSavings;
    lines.push(`  total session-start tool tokens: ${a.beforeTokens} -> ${a.afterTokens} (saved ${a.savedTokens} tok / ${a.reductionPct}%)`);
  }
  return `${lines.join('\n')}\n`;
}

function main(argv) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    process.stderr.write(`agent-mcp-diet: NOT_CHECKED (${parsed.error})\n`);
    return 2;
  }
  const report = buildAuditReport(parsed.dir, {
    baselineTools: parsed.baselineTools,
    tokensPerTool: parsed.tokensPerTool,
  });
  process.stdout.write(parsed.json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report));
  return exitCodeFor(report.status);
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { DEFAULT_BASELINE_TOOLS, parseArgs, exitCodeFor, buildAuditReport, formatReport, main };
