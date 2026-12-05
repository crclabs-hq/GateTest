#!/usr/bin/env node
'use strict';
/** Offline Multi-Cloud IAM Policy & Privilege-Escalation Auditor CLI. */
const fs = require('node:fs');
const path = require('node:path');
const { auditCloudIamPolicies, formatMarkdown, formatSarif, readRegularFileNoFollow } = require('../src/core/cloud-iam-policy-auditor');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const FORMATS = new Set(['json', 'md', 'sarif']);
const USAGE = [
  'Usage: gatetest-iam-audit [--target <path>] [--format json|md|sarif] [--out <path>] [--sign-key <pem>] [--strict] [--help]',
  '  --target <path>   Policy file or directory to audit (default: .)',
  '  --format <fmt>    Output format: json | md | sarif (default: json)',
  '  --out <path>      Write formatted output to file (O_NOFOLLOW)',
  '  --sign-key <pem>  Ed25519 private key PEM to attach DSSE v1 attestation',
  '  --strict          Exit 1 on ADVISORY in addition to BLOCKED',
  '  -h, --help        Show help',
].join('\n');

function parseArgs(argv) {
  const opts = { target: '.', format: 'json', out: null, signKey: null, strict: false, help: false };
  const valueFlags = { '--target': 'target', '--format': 'format', '--out': 'out', '--sign-key': 'signKey' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--strict') { opts.strict = true; continue; }
    const eq = arg.indexOf('=');
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    const key = valueFlags[flag];
    if (!key) throw new Error(`Unknown option: ${arg}`);
    const val = eq > 0 ? arg.slice(eq + 1) : argv[++i];
    if (!val || (eq < 0 && val.startsWith('--'))) throw new Error(`Missing value for ${flag}`);
    opts[key] = val;
  }
  if (!FORMATS.has(opts.format)) throw new Error(`Unsupported --format "${opts.format}" (expected json|md|sarif)`);
  return opts;
}

function writeFileNoFollow(filePath, content) {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  let fd = null;
  try {
    fd = fs.openSync(abs, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | O_NOFOLLOW, 0o644);
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Refused non-regular output path: ${filePath}`);
    fs.writeFileSync(fd, content, 'utf8');
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch (err) { void err; } } }
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { process.stderr.write(`[gatetest-iam-audit] ${err.message}\n${USAGE}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  try {
    let privateKeyPem = null;
    if (opts.signKey) {
      const keyRead = readRegularFileNoFollow(path.resolve(opts.signKey), 64 * 1024);
      if (!keyRead.ok) throw new Error(`Unable to read --sign-key: ${keyRead.reason}`);
      privateKeyPem = keyRead.content;
    }
    const report = auditCloudIamPolicies(opts.target, privateKeyPem ? { privateKeyPem } : {});
    const output = opts.format === 'md' ? formatMarkdown(report) : `${JSON.stringify(opts.format === 'sarif' ? formatSarif(report) : report, null, 2)}\n`;
    if (opts.out) writeFileNoFollow(opts.out, output);
    process.stdout.write(output);
    if (report.status === 'NOT CHECKED' || report.status === 'NOT_CHECKED') return 2;
    return report.status === 'BLOCKED' || (report.status === 'ADVISORY' && opts.strict) ? 1 : 0;
  } catch (err) {
    process.stderr.write(`[gatetest-iam-audit] ${err && err.message ? err.message : String(err)}\n`);
    return 2;
  }
}

process.exitCode = main();
