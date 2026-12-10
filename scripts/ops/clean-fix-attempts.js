#!/usr/bin/env node
'use strict';
/**
 * CLI for deterministic, fail-closed cleanup of fixture-polluted `fix-attempts.jsonl` (GT-F.9).
 * Exit codes: 0 CLEAN/CLEANED/dry-run, 1 dry-run POLLUTED with --fail-on-polluted, 2 NOT CHECKED, 64 bad args (EX_USAGE).
 */

const path = require('path');
const { telemetryDir } = require('../../src/core/telemetry-home');
const { cleanFixAttemptsStore } = require('../../src/core/fix-attempts-cleanup');

function parseArgs(argv) {
  const opts = { path: path.join(telemetryDir(), 'telemetry', 'fix-attempts.jsonl'), apply: false, json: false, failOnPolluted: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--apply') opts.apply = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--fail-on-polluted') opts.failOnPolluted = true;
    else if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--path' || a.startsWith('--path=')) {
      const val = a === '--path' ? argv[++i] : a.slice(7);
      if (val === undefined || !val.trim() || val.startsWith('-')) throw new Error('--path requires a non-empty file path');
      opts.path = val;
    }
    else throw new Error(`unknown or incomplete argument "${a}"`);
  }
  return opts;
}

function main(argv, io = { stdout: process.stdout, stderr: process.stderr }) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) {
    io.stderr.write(`clean-fix-attempts: ${err.message}\n`);
    return 64;
  }
  if (opts.help) {
    io.stdout.write('Usage: node scripts/ops/clean-fix-attempts.js [--path <jsonl>] [--apply] [--fail-on-polluted] [--json]\n');
    return 0;
  }
  const report = cleanFixAttemptsStore(opts.path, { apply: opts.apply });
  if (opts.json) {
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (report.status === 'NOT CHECKED') {
    io.stdout.write(`NOT CHECKED: ${report.reason}\n`);
  } else if (report.status === 'CLEANED') {
    io.stdout.write(`CLEANED: purged ${report.purgedCount} fixture-polluted record(s), kept ${report.keptCount} production record(s) in ${report.path}\n`);
  } else if (report.status === 'POLLUTED') {
    io.stdout.write(`POLLUTED (dry-run): found ${report.wouldPurgeCount} fixture-polluted record(s) out of ${report.totalRecords} in ${report.path}\n`);
  } else {
    io.stdout.write(`CLEAN: ${report.keptCount} production record(s), 0 fixture-polluted records in ${report.path}\n`);
  }
  if (report.status === 'NOT CHECKED') return 2;
  if (report.status === 'POLLUTED' && opts.failOnPolluted) return 1;
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { parseArgs, main };
