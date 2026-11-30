#!/usr/bin/env node
'use strict';

/** Offline Kubernetes RBAC, NetworkPolicy & PSA Zero-Trust Auditor CLI (`gatetest-k8s-rbac`). */

const fs = require('node:fs');
const path = require('node:path');
const { auditK8sRbacNetpol, formatMarkdown, formatSarif } = require('../src/core/k8s-rbac-netpol-auditor');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const USAGE = 'Usage: gatetest-k8s-rbac [--target <path>] [--format json|md|sarif] [--out <path>] [--sign-key <priv.pem>] [--strict] [--help]';

function readNoFollow(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(path.resolve(filePath), fs.constants.O_RDONLY | O_NOFOLLOW);
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Not a regular file: ${filePath}`);
    return fs.readFileSync(fd, 'utf8');
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch (e) { void e; } } }
}

function writeNoFollow(filePath, content) {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  let fd = null;
  try {
    fd = fs.openSync(abs, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | O_NOFOLLOW, 0o644);
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Refused non-regular output: ${filePath}`);
    fs.writeFileSync(fd, content, 'utf8');
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch (e) { void e; } } }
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
  if (!['json', 'md', 'sarif'].includes(opts.format)) throw new Error(`Invalid --format "${opts.format}"`);
  return opts;
}

function main(argv) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) { process.stderr.write(`${err.message}\n${USAGE}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  try {
    const privateKeyPem = opts.signKey ? readNoFollow(opts.signKey) : null;
    const report = auditK8sRbacNetpol(opts.target, privateKeyPem ? { privateKeyPem } : {});
    const rendered = opts.format === 'md' ? formatMarkdown(report)
      : `${JSON.stringify(opts.format === 'sarif' ? formatSarif(report) : report, null, 2)}\n`;
    if (opts.out) writeNoFollow(opts.out, rendered);
    process.stdout.write(rendered);
    return (report.status === 'BLOCKED' || (opts.strict && report.status === 'ADVISORY')) ? 1 : 0;
  } catch (err) {
    process.stderr.write(`gatetest-k8s-rbac error: ${err && err.message ? err.message : String(err)}\n`);
    return 2;
  }
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { main };
