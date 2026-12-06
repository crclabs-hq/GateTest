#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { UI_TASTE_RULES, checkUiFile, checkUiDirectory } = require('../../src/core/ui-taste-rules');

function parseArgs(argv) {
  const opts = { target: 'website/app/components', json: false, help: false };
  for (const arg of argv) {
    if (arg === '--json') opts.json = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg.startsWith('-')) throw new Error(`Unknown flag: ${arg}`);
    else opts.target = arg;
  }
  return opts;
}

const emptyByRule = () => Object.fromEntries(UI_TASTE_RULES.map((r) => [r.id, 0]));
const toRel = (root, p) => (path.relative(root, p) || path.basename(p)).split(path.sep).join('/');

function runCheck(targetArg) {
  const resolved = path.resolve(process.cwd(), targetArg);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (err) {
    return {
      status: 'not_checked', checked: false, reason: err && err.code ? err.code : 'unreadable_target', target: targetArg,
      summary: { filesScanned: 0, passed: 0, blocked: 0, notChecked: 1, totalFindings: 0, byRule: emptyByRule() }, findings: [],
    };
  }
  if (stat.isFile()) {
    const byRule = emptyByRule();
    const res = checkUiFile(resolved);
    for (const f of res.findings) byRule[f.ruleId] = (byRule[f.ruleId] || 0) + 1;
    return {
      status: res.status, checked: res.checked, reason: res.reason || null, target: targetArg,
      summary: {
        filesScanned: 1, passed: res.status === 'passed' ? 1 : 0, blocked: res.status === 'blocked' ? 1 : 0,
        notChecked: res.status === 'not_checked' ? 1 : 0, totalFindings: res.findings.length, byRule,
      },
      findings: res.findings.map((f) => ({ file: path.basename(resolved), ...f })),
    };
  }
  const dir = checkUiDirectory(resolved);
  const findings = dir.results.flatMap((r) => r.findings.map((f) => ({ file: toRel(resolved, r.filePath), ...f })));
  return { status: dir.status, checked: dir.checked, reason: dir.reason || null, target: targetArg, summary: dir.summary, findings };
}

function formatText(report) {
  const tag = report.status === 'passed' ? 'PASS' : (report.status === 'blocked' ? 'BLOCKED' : 'NOT CHECKED');
  const s = report.summary;
  const lines = [`[${tag}] ui-taste-check target=${report.target} files=${s.filesScanned} passed=${s.passed} blocked=${s.blocked} not_checked=${s.notChecked} findings=${s.totalFindings}`];
  if (report.reason) lines.push(`reason: ${report.reason}`);
  for (const [id, n] of Object.entries(s.byRule)) if (n > 0) lines.push(`  ${id}: ${n}`);
  for (const f of report.findings.slice(0, 25)) lines.push(`  - ${f.file}:${f.line} [${f.ruleId}] ${f.message}`);
  if (report.findings.length > 25) lines.push(`  ... (${report.findings.length - 25} more findings)`);
  return `${lines.join('\n')}\n`;
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`ui-taste-check: ${err.message}\nUsage: node scripts/ops/ui-taste-check.js [target] [--json]\n`);
    process.exit(2);
  }
  if (opts.help) { process.stdout.write('Usage: node scripts/ops/ui-taste-check.js [target] [--json]\n'); process.exit(0); }
  const report = runCheck(opts.target);
  process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : formatText(report));
  process.exit(report.status === 'passed' ? 0 : (report.status === 'blocked' ? 1 : 2));
}

main();
