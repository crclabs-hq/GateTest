#!/usr/bin/env node
'use strict';

/** Offline Terraform State, Backend Encryption & Plan Security Audit CLI. */

const fs = require('node:fs');
const path = require('node:path');
const { auditTfstateSecurity, formatMarkdown, formatSarif, signDsse, readRegularNoFollow } = require('../src/core/tfstate-security-auditor');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const USAGE = 'Usage: gatetest-tfstate-audit [--target <path>] [--format json|md|sarif] [--out <path>] [--sign-key <pem>] [--strict] [--help]';
const VALUE_FLAGS = Object.freeze({ '--target': 'target', '--format': 'format', '--out': 'out', '--sign-key': 'signKey' });
const VALID_FORMATS = new Set(['json', 'md', 'sarif']);

function parseArgs(argv) {
  const opts = { target: '.', format: 'json', out: null, signKey: null, strict: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--strict') { opts.strict = true; continue; }
    const eq = arg.indexOf('=');
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    const key = VALUE_FLAGS[flag];
    if (!key) throw new Error(`Unknown option: ${arg}`);
    const val = eq > 0 ? arg.slice(eq + 1) : argv[++i];
    if (!val || (eq < 0 && val.startsWith('--'))) throw new Error(`Missing value for ${flag}`);
    opts[key] = val;
  }
  if (!VALID_FORMATS.has(opts.format)) throw new Error(`Unsupported --format "${opts.format}"; expected json, md, or sarif`);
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
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch (e) { void e; } } }
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { process.stderr.write(`${err.message}\n${USAGE}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  try {
    const report = auditTfstateSecurity(opts.target);
    let dsse = null;
    if (opts.signKey) {
      const keyRead = readRegularNoFollow(path.resolve(opts.signKey), null, 64 * 1024);
      if (!keyRead.ok) throw new Error(`Failed reading --sign-key: ${keyRead.reason}`);
      dsse = signDsse(report, keyRead.content);
    }
    const rendered = opts.format === 'md' ? formatMarkdown(report) : `${JSON.stringify(opts.format === 'sarif' ? formatSarif(report) : (dsse ? { ...report, dsse } : report), null, 2)}\n`;
    if (opts.out) writeNoFollow(opts.out, rendered);
    process.stdout.write(rendered);
    return (report.status === 'BLOCKED' || (opts.strict && report.status === 'ADVISORY')) ? 1 : 0;
  } catch (err) { process.stderr.write(`gatetest-tfstate-audit error: ${err && err.message ? err.message : String(err)}\n`); return 2; }
}

process.exit(main());
