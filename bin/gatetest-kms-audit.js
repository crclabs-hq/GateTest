#!/usr/bin/env node
'use strict';
/** GateTest Sovereign Offline KMS, Vault, SOPS & Kubernetes Secret-Encryption Policy CLI. */
const fs = require('node:fs'), path = require('node:path');
const { auditKmsVaultPolicy, formatMarkdown, formatSarif, readRegularFileNoFollow } = require('../src/core/kms-vault-policy-auditor');
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const USAGE = 'Usage: gatetest-kms-audit [--target <path>] [--format json|md|sarif] [--out <path>] [--sign-key <pem>] [--strict] [--help]';

function parseArgs(argv) {
  const opts = { target: '.', format: 'json', out: null, signKey: null, strict: false, help: false };
  const valMap = { '--target': 'target', '--format': 'format', '--out': 'out', '--sign-key': 'signKey' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--strict') { opts.strict = true; continue; }
    const eq = arg.indexOf('=');
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    if (!Object.prototype.hasOwnProperty.call(valMap, flag)) throw new Error(`Unknown option: ${arg}`);
    const val = eq > 0 ? arg.slice(eq + 1) : argv[++i];
    if (!val || (eq < 0 && val.startsWith('--'))) throw new Error(`Missing value for ${flag}`);
    opts[valMap[flag]] = val;
  }
  if (!['json', 'md', 'sarif'].includes(opts.format)) throw new Error(`Unsupported --format "${opts.format}" (expected json|md|sarif)`);
  return opts;
}

function writeNoFollow(filePath, content) {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  let fd = null;
  try {
    fd = fs.openSync(abs, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | O_NOFOLLOW, 0o644);
    if (!fs.fstatSync(fd).isFile()) throw Object.assign(new Error(`Refused non-regular output: ${filePath}`), { code: 'EINVAL' });
    fs.writeFileSync(fd, content, 'utf8');
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch (err) { void err; } } }
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { process.stderr.write(`${err.message}\n${USAGE}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  try {
    let privateKeyPem = null;
    if (opts.signKey) {
      const keyRead = readRegularFileNoFollow(path.resolve(opts.signKey), null, 64 * 1024);
      if (!keyRead.ok) throw new Error(`Cannot read --sign-key: ${keyRead.reason}`);
      privateKeyPem = keyRead.content;
    }
    const report = auditKmsVaultPolicy(opts.target, privateKeyPem ? { privateKeyPem } : {});
    const output = opts.format === 'md' ? formatMarkdown(report) : `${JSON.stringify(opts.format === 'sarif' ? formatSarif(report) : report, null, 2)}\n`;
    if (opts.out) writeNoFollow(opts.out, output);
    process.stdout.write(output);
    if (report.status === 'NOT CHECKED' || report.status === 'NOT_CHECKED') return 2;
    return report.status === 'BLOCKED' || (report.status === 'ADVISORY' && opts.strict) ? 1 : 0;
  } catch (err) {
    process.stderr.write(`gatetest-kms-audit error: ${err && err.message ? err.message : String(err)}\n`);
    return 2;
  }
}

process.exitCode = main();
