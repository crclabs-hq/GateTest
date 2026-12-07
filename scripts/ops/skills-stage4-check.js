#!/usr/bin/env node
'use strict';

/**
 * ADR-014 Stage 4 Skills Contract Verifier CLI (GT-F.158).
 * Verifies `.claude/skills/{design-system,page-2026,public-copy}` read-only
 * with strict three-state honesty.
 *
 * Usage: node scripts/ops/skills-stage4-check.js [--root <dir>] [--json]
 * Exit codes: 0 PASSED, 1 BLOCKED, 2 NOT CHECKED.
 */

const path = require('node:path');
const { STATES, auditSkillsStage4 } = require('../../src/core/skills-stage4-contract');

function parseArgs(argv) {
  const opts = { root: process.cwd(), json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') { opts.json = true; continue; }
    const readVal = (flag) => (a === flag ? argv[++i] : a.slice(flag.length + 1));
    if (a === '--root' || a.startsWith('--root=')) {
      const val = readVal('--root');
      if (!val || val.startsWith('-')) return { error: 'Missing value for --root' };
      opts.root = path.resolve(val);
      continue;
    }
    return { error: `Unknown argument: ${a}` };
  }
  return opts;
}

const exitCodeFor = (status) => (status === STATES.PASSED ? 0 : status === STATES.BLOCKED ? 1 : 2);

function formatReport(report) {
  const s = report.summary || { total: 0, passed: 0, blocked: 0, notChecked: 0 };
  const lines = [
    `skills-stage4: ${report.status} (${s.passed}/${s.total} passed, ${s.blocked} blocked, ${s.notChecked} not checked)`,
  ];
  for (const r of report.reasons || []) lines.push(`  reason: ${r}`);
  for (const skill of report.skills || []) {
    lines.push(`  - ${skill.name}: ${skill.status} (README: ${skill.readmeState})`);
    for (const f of skill.findings || []) lines.push(`      * finding: ${f}`);
    for (const nc of skill.notCheckedReasons || []) lines.push(`      * not checked: ${nc}`);
  }
  return `${lines.join('\n')}\n`;
}

function main(argv) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    process.stderr.write(`skills-stage4: NOT CHECKED (${parsed.error})\n`);
    return 2;
  }
  const report = auditSkillsStage4(parsed.root);
  process.stdout.write(parsed.json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report));
  return exitCodeFor(report.status);
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { parseArgs, exitCodeFor, formatReport, main };
