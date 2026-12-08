#!/usr/bin/env node
'use strict';

/**
 * Ops Verifier CLI for systemd unit hardening (GT-3.1).
 * Usage: node scripts/ops/verify-systemd-hardening.js [--dir <path>] [--strict-protect-system] [--json] [--help]
 * Exit codes: 0 PASSED, 1 BLOCKED, 2 NOT CHECKED.
 */

const path = require('node:path');
const { auditRepoSystemdUnits } = require('../../src/core/systemd-unit-hardening');

const DEFAULT_DIR = 'infra/systemd';
const USAGE = [
  'Usage: verify-systemd-hardening.js [--dir <path>] [--strict-protect-system] [--json] [--help]',
  '',
  'Audits systemd .service unit files for security hardening directives.',
  `  --dir <path>              Directory containing .service units (default: ${DEFAULT_DIR})`,
  '  --strict-protect-system   Require ProtectSystem=strict (or TemporaryFileSystem=/:ro)',
  '  --json                    Emit machine-readable JSON report',
  '  --help, -h                Show this help text',
  '',
  'Exit codes: 0 PASSED | 1 BLOCKED | 2 NOT CHECKED',
].join('\n');

const exitCodeFor = (status) => (status === 'PASSED' ? 0 : status === 'BLOCKED' ? 1 : 2);

function parseArgs(argv = []) {
  const hasJson = argv.includes('--json');
  const opts = { ok: true, help: false, dir: DEFAULT_DIR, json: hasJson, requireStrictProtectSystem: false, error: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (arg === '--strict-protect-system') { opts.requireStrictProtectSystem = true; continue; }
    if (arg === '--dir' || arg.startsWith('--dir=')) {
      const val = arg === '--dir' ? argv[++i] : arg.slice('--dir='.length);
      if (typeof val !== 'string' || !val.trim() || val.startsWith('-')) {
        return { ...opts, json: opts.json || hasJson, ok: false, error: 'Missing or invalid value for --dir' };
      }
      opts.dir = val;
      continue;
    }
    return { ...opts, json: opts.json || hasJson, ok: false, error: `Unknown argument: ${arg}` };
  }
  return opts;
}

function formatText(report) {
  const lines = [
    `[verify-systemd-hardening] status=${report.status} dir=${report.unitsDir || '(none)'} total=${report.total} passed=${report.passed} blocked=${report.blocked} notChecked=${report.notChecked}`,
  ];
  if (report.reason) lines.push(`  reason: ${report.reason}`);
  for (const u of report.units || []) {
    const detail = u.reason ? ` (${u.reason})` : ` (${u.violations.length} violation${u.violations.length === 1 ? '' : 's'})`;
    lines.push(`  [${u.status}] ${u.unitName} user=${u.user || '(unset)'}${detail}`);
    for (const v of u.violations || []) {
      lines.push(`    - [${v.code}] ${v.directive}: ${v.message}`);
    }
  }
  return `${lines.join('\n')}\n`;
}

function runCli(argv = process.argv.slice(2)) {
  const parsed = parseArgs(argv);
  if (parsed.help) {
    return { exitCode: 0, status: 'HELP', report: null, stdout: `${USAGE}\n`, stderr: '' };
  }
  if (!parsed.ok) {
    const report = { status: 'NOT CHECKED', unitsDir: null, total: 0, passed: 0, blocked: 0, notChecked: 0, units: [], reason: parsed.error };
    const stdout = parsed.json ? `${JSON.stringify(report, null, 2)}\n` : '';
    const stderr = parsed.json ? '' : `[verify-systemd-hardening] NOT CHECKED: ${parsed.error}\n${USAGE}\n`;
    return { exitCode: 2, status: 'NOT CHECKED', report, stdout, stderr };
  }
  const targetDir = path.resolve(parsed.dir);
  const report = auditRepoSystemdUnits(targetDir, { requireStrictProtectSystem: parsed.requireStrictProtectSystem });
  const stdout = parsed.json ? `${JSON.stringify(report, null, 2)}\n` : formatText(report);
  return { exitCode: exitCodeFor(report.status), status: report.status, report, stdout, stderr: '' };
}

if (require.main === module) {
  const res = runCli(process.argv.slice(2));
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exitCode = res.exitCode;
}

module.exports = { USAGE, parseArgs, exitCodeFor, formatText, runCli };
