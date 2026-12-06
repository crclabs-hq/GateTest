#!/usr/bin/env node
'use strict';

/** Offline Cloud Object-Storage & Data-Lake Security Posture CLI (`gatetest-storage-audit`). */

const fs = require('node:fs');
const path = require('node:path');
const { readRegularNoFollow, auditObjectStoragePosture, formatMarkdown, formatSarif, signDsse } = require('../src/core/object-storage-posture-auditor');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const FORMATS = new Set(['json', 'md', 'sarif']);
const USAGE = 'Usage: gatetest-storage-audit [--target <path>] [--format json|md|sarif] [--out <path>] [--sign-key <pem>] [--strict] [--help]';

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

function parseArgs(argv) {
  const opts = { target: '.', format: 'json', out: null, signKey: null, strict: false, help: false };
  const flags = { '--target': 'target', '--format': 'format', '--out': 'out', '--sign-key': 'signKey' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (a === '--strict') { opts.strict = true; continue; }
    const eq = a.indexOf('=');
    const k = eq > 0 ? a.slice(0, eq) : a;
    if (Object.prototype.hasOwnProperty.call(flags, k)) {
      const v = eq > 0 ? a.slice(eq + 1) : argv[++i];
      if (!v || (eq < 0 && v.startsWith('--'))) throw new Error(`Missing value for ${k}`);
      opts[flags[k]] = v; continue;
    }
    throw new Error(`Unknown option: ${a}`);
  }
  if (!FORMATS.has(opts.format)) throw new Error(`Invalid --format "${opts.format}"; expected json, md, or sarif`);
  return opts;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { process.stderr.write(`${err.message}\n${USAGE}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  try {
    const report = auditObjectStoragePosture(opts.target);
    if (opts.signKey) {
      const rd = readRegularNoFollow(path.resolve(opts.signKey), null, 64 * 1024);
      if (!rd.ok) throw new Error(`Cannot read --sign-key: ${rd.reason}`);
      report.dsse = signDsse(report, rd.content);
    }
    const rendered = opts.format === 'md'
      ? formatMarkdown(report)
      : (opts.format === 'sarif' ? `${JSON.stringify(formatSarif(report), null, 2)}\n` : `${JSON.stringify(report, null, 2)}\n`);
    if (opts.out) writeNoFollow(opts.out, rendered);
    process.stdout.write(rendered);
    if (report.status === 'NOT CHECKED' || report.status === 'NOT_CHECKED') return 2;
    return report.status === 'BLOCKED' || (opts.strict && report.status === 'ADVISORY') ? 1 : 0;
  } catch (err) {
    process.stderr.write(`gatetest-storage-audit error: ${err && err.code === 'ELOOP' ? 'Symlink refused (O_NOFOLLOW)' : (err && err.message ? err.message : String(err))}\n`);
    return 2;
  }
}

process.exitCode = main();
