#!/usr/bin/env node
'use strict';

/** Offline CBOM (CycloneDX 1.6) & Post-Quantum Readiness (CNSA 2.0 / FIPS 203-205) CLI. */

const fs = require('node:fs');
const path = require('node:path');
const { auditCbomPqc, formatMarkdown, formatSarif, signDsse } = require('../src/core/cbom-pqc-auditor');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const FORMATS = new Set(['json', 'cbom', 'md', 'sarif']);
const USAGE = 'Usage: gatetest-cbom-audit [--target <path>] [--format json|cbom|md|sarif] [--out <path>] [--sign-key <pem>] [--strict] [--help]\nExit codes: 0 PASSED/ADVISORY/NOT CHECKED | 1 BLOCKED (or ADVISORY with --strict) | 2 error';

function withFileNoFollow(filePath, flags, mode, fn) {
  let fd = null;
  try {
    fd = fs.openSync(path.resolve(filePath), flags | O_NOFOLLOW, mode);
    if (!fs.fstatSync(fd).isFile()) throw Object.assign(new Error(`Not a regular file: ${filePath}`), { code: 'EINVAL' });
    return fn(fd);
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch (err) { void err; } } }
}

const readNoFollow = (p) => withFileNoFollow(p, fs.constants.O_RDONLY, 0, (fd) => fs.readFileSync(fd, 'utf8'));
function writeNoFollow(p, content) {
  fs.mkdirSync(path.dirname(path.resolve(p)), { recursive: true });
  return withFileNoFollow(p, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC, 0o644, (fd) => fs.writeFileSync(fd, content, 'utf8'));
}

function parseArgs(argv) {
  const opts = { target: '.', format: 'json', out: null, signKey: null, strict: false, help: false };
  const map = { '--target': 'target', '--format': 'format', '--out': 'out', '--sign-key': 'signKey' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (a === '--strict') { opts.strict = true; continue; }
    const eq = a.indexOf('=');
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (Object.prototype.hasOwnProperty.call(map, flag)) {
      const val = eq > 0 ? a.slice(eq + 1) : argv[++i];
      if (!val || (eq < 0 && val.startsWith('--'))) throw new Error(`Missing value for ${flag}`);
      opts[map[flag]] = val; continue;
    }
    throw new Error(`Unknown option: ${a}`);
  }
  if (!FORMATS.has(opts.format)) throw new Error(`Unsupported --format "${opts.format}"; expected json|cbom|md|sarif`);
  return opts;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { process.stderr.write(`${err.message}\n${USAGE}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  try {
    const report = auditCbomPqc(opts.target);
    if (opts.signKey) report.dsse = signDsse(report, readNoFollow(opts.signKey));
    const rendered = opts.format === 'md' ? formatMarkdown(report) : `${JSON.stringify(opts.format === 'cbom' ? report.cbom : (opts.format === 'sarif' ? formatSarif(report) : report), null, 2)}\n`;
    if (opts.out) writeNoFollow(opts.out, rendered);
    process.stdout.write(rendered);
    return (report.status === 'BLOCKED' || (opts.strict && report.status === 'ADVISORY')) ? 1 : 0;
  } catch (err) {
    process.stderr.write(`gatetest-cbom-audit error: ${err && err.code === 'ELOOP' ? 'Symlink refused (O_NOFOLLOW)' : ((err && err.message) || String(err))}\n`);
    return 2;
  }
}

process.exit(main());
