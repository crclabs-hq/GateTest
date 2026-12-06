#!/usr/bin/env node
'use strict';

/**
 * Builder Enforcement Stop Gate CLI (GT-F.138).
 * Usage: node scripts/ops/builder-stop-gate.js --tests <csv> [--base <ref>] [--typecheck] [--cwd <dir>] [--json]
 * Exit codes: 0 PASSED, 1 BLOCKED, 2 NOT_CHECKED.
 */

const path = require('node:path');
const { evaluateBuilderStop } = require('../../src/core/builder-stop-gate');

function parseArgs(argv) {
  const opts = { baseRef: undefined, testFiles: [], runTypecheck: false, json: false, repoRoot: process.cwd() };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') { opts.json = true; continue; }
    if (a === '--typecheck') { opts.runTypecheck = true; continue; }
    const readVal = (flag) => (a === flag ? argv[++i] : a.slice(flag.length + 1));
    if (a === '--base' || a.startsWith('--base=')) {
      const val = readVal('--base');
      if (!val || val.startsWith('-')) return { error: 'Missing value for --base' };
      opts.baseRef = val;
      continue;
    }
    if (a === '--tests' || a.startsWith('--tests=')) {
      const val = readVal('--tests');
      if (!val || val.startsWith('-')) return { error: 'Missing value for --tests' };
      opts.testFiles.push(...val.split(',').map((s) => s.trim()).filter(Boolean));
      continue;
    }
    if (a === '--cwd' || a.startsWith('--cwd=')) {
      const val = readVal('--cwd');
      if (!val || val.startsWith('-')) return { error: 'Missing value for --cwd' };
      opts.repoRoot = path.resolve(val);
      continue;
    }
    return { error: `Unknown argument: ${a}` };
  }
  return opts;
}

const exitCodeFor = (status) => (status === 'PASSED' ? 0 : status === 'BLOCKED' ? 1 : 2);

function formatReport(verdict) {
  const lines = [`builder-stop-gate: ${verdict.status} (allowStop=${verdict.allowStop})`];
  for (const [name, check] of Object.entries(verdict.checks || {})) {
    lines.push(`  - ${name}: ${check.status} (${check.reason})`);
  }
  for (const v of (verdict.checks && verdict.checks.diff && verdict.checks.diff.violations) || []) {
    lines.push(`    * ${v.file}:${v.line} [${v.rule}] ${v.reason}`);
  }
  return `${lines.join('\n')}\n`;
}

function main(argv) {
  const parsed = parseArgs(argv);
  if (parsed.error) {
    process.stderr.write(`builder-stop-gate: NOT_CHECKED (${parsed.error})\n`);
    return 2;
  }
  const verdict = evaluateBuilderStop({
    repoRoot: parsed.repoRoot,
    baseRef: parsed.baseRef,
    testFiles: parsed.testFiles,
    runTypecheck: parsed.runTypecheck,
  });
  process.stdout.write(parsed.json ? `${JSON.stringify(verdict, null, 2)}\n` : formatReport(verdict));
  return exitCodeFor(verdict.status);
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { parseArgs, exitCodeFor, formatReport, main };
