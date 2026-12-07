#!/usr/bin/env node
'use strict';

/** GT-F.323: Anti-hand-typed precision/recall/FP figure guard across shipped copy. Exit: 0 PASSED, 1 BLOCKED, 2 NOT CHECKED. */
const path = require('path');
const { notChecked, scanPrecisionCopy } = require('../../src/core/precision-copy-guard');

const DEFAULT_ROOT = path.resolve(__dirname, '..', '..');

function parseArgs(argv) {
  let root = DEFAULT_ROOT;
  const json = argv.includes('--json');
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') continue;
    if (arg === '--root') {
      const next = argv[i + 1];
      if (typeof next !== 'string' || next.trim() === '' || next.startsWith('-')) return { ok: false, json, error: 'Missing or invalid value for --root.' };
      root = next; i += 1;
    } else if (arg.startsWith('--root=')) {
      const val = arg.slice('--root='.length);
      if (val.trim() === '') return { ok: false, json, error: 'Empty value for --root=.' };
      root = val;
    } else return { ok: false, json, error: `Unknown or incomplete argument: ${arg}` };
  }
  return { ok: true, root, json };
}

function formatText(r) {
  const lines = [
    `[precision-copy-guard] status=${r.status} scannedFiles=${r.scannedFiles} generatedImportFiles=${r.generatedImportFiles} findings=${r.findings.length} unreadableFiles=${r.unreadableFiles.length}`,
    r.reason,
    ...r.unreadableFiles.map((u) => `  UNREADABLE ${u.path}: ${u.error}`),
    ...r.findings.map((f) => `  ${f.file}:${f.line} [${f.ruleId}] "${f.match}" — ${f.excerpt}`),
  ];
  return lines.join('\n');
}

function main(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    if (parsed.json) process.stdout.write(`${JSON.stringify(notChecked('', parsed.error, []), null, 2)}\n`);
    else process.stderr.write(`${parsed.error}\nUsage: node scripts/ops/check-precision-copy.js [--root <dir>] [--json]\n`);
    return 2;
  }
  const result = scanPrecisionCopy(parsed.root);
  process.stdout.write(parsed.json ? `${JSON.stringify(result, null, 2)}\n` : `${formatText(result)}\n`);
  return result.exitCode;
}

if (require.main === module) process.exit(main());
module.exports = { parseArgs, formatText, main };
