#!/usr/bin/env node
'use strict';

/** GateTest Offline Self-Hosted CI Runner & Build-Sandbox Isolation Auditor CLI. */

const fs = require('node:fs'), path = require('node:path');
const { readTextSafe, auditCiRunnerConfigs, formatMarkdown, formatSarif, signDsse } = require('../src/core/ci-runner-sandbox-auditor');

const USAGE = [
  'Usage: gatetest-runner-audit [--target <path>] [--format json|md|sarif] [options]',
  '  --target <path>       Target file or directory to audit (default: .)',
  '  --format <fmt>        Output format: json | md | sarif (default: json)',
  '  --out <path>          Write formatted report to file',
  '  --sign-key <pem>      Ed25519 private key PEM path to attach DSSE v1 attestation',
  '  --strict              Exit 1 on ADVISORY status in addition to BLOCKED',
  '  -h, --help            Show this help message',
].join('\n');

const VALUE_FLAGS = Object.freeze({ '--target': 'target', '--format': 'format', '--out': 'out', '--sign-key': 'signKey' });

function parseArgs(argv) {
  const opts = { target: '.', format: 'json', out: null, signKey: null, strict: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--strict') { opts.strict = true; continue; }
    const eq = arg.indexOf('='), flag = eq === -1 ? arg : arg.slice(0, eq), key = VALUE_FLAGS[flag];
    if (!key) throw new Error(`Unknown argument: ${arg}`);
    if (eq !== -1) opts[key] = arg.slice(eq + 1);
    else if (i + 1 < argv.length) opts[key] = argv[++i];
    else throw new Error(`Missing value for ${flag}`);
  }
  if (!['json', 'md', 'sarif'].includes(opts.format)) throw new Error(`Unsupported --format "${opts.format}" (expected json|md|sarif)`);
  return opts;
}

const die = (msg, code = 2) => { process.stderr.write(`[gatetest-runner-audit] ${msg}\n`); process.exit(code); };

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { die(`${err.message}\n${USAGE}`, 2); }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); process.exit(0); }
  const report = auditCiRunnerConfigs(opts.target);
  let dsse = null;
  if (opts.signKey) {
    const keyRead = readTextSafe(path.resolve(opts.signKey), { maxBytes: 64 * 1024 });
    if (!keyRead.ok) die(`Signing key error: ${keyRead.reason}`, 2);
    try { dsse = signDsse(report, keyRead.content); } catch (err) { die(`DSSE signing failed: ${err.message}`, 2); }
  }
  const output = opts.format === 'md' ? `${formatMarkdown(report)}\n`
    : opts.format === 'sarif' ? `${JSON.stringify(formatSarif(report), null, 2)}\n`
      : `${JSON.stringify(dsse ? { ...report, dsse } : report, null, 2)}\n`;
  if (opts.out) { const absOut = path.resolve(opts.out); fs.mkdirSync(path.dirname(absOut), { recursive: true }); fs.writeFileSync(absOut, output, 'utf8'); }
  process.stdout.write(output);
  process.exitCode = (report.status === 'NOT CHECKED' || report.status === 'NOT_CHECKED')
    ? 2
    : (report.status === 'BLOCKED' || (opts.strict && report.status === 'ADVISORY') ? 1 : 0);
}

main();
