#!/usr/bin/env node
'use strict';

/**
 * GT-F.323: Anti-hand-typed precision/recall/FP figure guard across shipped copy.
 * Usage: node scripts/ops/check-precision-copy.js [--root <dir>] [--json]
 * Exit codes: 0 PASSED, 1 BLOCKED, 2 NOT CHECKED (fail-closed).
 */

const path = require('path');
const { scanPrecisionCopy } = require('../../src/core/precision-copy-guard');

const DEFAULT_ROOT = path.resolve(__dirname, '..', '..');

function parseArgs(argv) {
  let root = DEFAULT_ROOT;
  let json = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') json = true;
    else if (arg === '--root' && argv[i + 1]) { root = argv[i + 1]; i += 1; }
    else if (arg.startsWith('--root=')) root = arg.slice('--root='.length);
    else return { ok: false, error: `Unknown or incomplete argument: ${arg}` };
  }
  return { ok: true, root, json };
}

function formatText(result) {
  const lines = [
    `[precision-copy-guard] status=${result.status} scannedFiles=${result.scannedFiles} generatedImportFiles=${result.generatedImportFiles} findings=${result.findings.length} unreadableFiles=${result.unreadableFiles.length}`,
    result.reason,
  ];
  for (const u of result.unreadableFiles) lines.push(`  UNREADABLE ${u.path}: ${u.error}`);
  for (const f of result.findings) lines.push(`  ${f.file}:${f.line} [${f.ruleId}] "${f.match}" — ${f.excerpt}`);
  return lines.join('\n');
}

function main(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error}\nUsage: node scripts/ops/check-precision-copy.js [--root <dir>] [--json]\n`);
    return 2;
  }
  const result = scanPrecisionCopy(parsed.root);
  process.stdout.write(parsed.json ? `${JSON.stringify(result, null, 2)}\n` : `${formatText(result)}\n`);
  return result.exitCode;
}

if (require.main === module) process.exit(main());

module.exports = { parseArgs, formatText, main };
