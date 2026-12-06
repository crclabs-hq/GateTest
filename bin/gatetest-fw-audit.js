#!/usr/bin/env node
'use strict';
/** GateTest Offline Cloud Firewall, Security-Group & Host iptables/nftables Perimeter Auditor CLI. */
const fs = require('node:fs');
const path = require('node:path');
const { auditFirewallPerimeter, formatMarkdown, formatSarif, readBoundedNoFollow } = require('../src/core/firewall-perimeter-auditor');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const USAGE = 'Usage: gatetest-fw-audit [--target <path>] [--format json|md|sarif] [--out <path>] [--sign-key <pem>] [--strict] [--help]';
const VALUE_FLAGS = Object.freeze({ '--target': 'target', '--format': 'format', '--out': 'out', '--sign-key': 'signKey' });

function writeNoFollow(destPath, content) {
  const abs = path.resolve(destPath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  let fd = null;
  try {
    fd = fs.openSync(abs, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | O_NOFOLLOW, 0o644);
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Refused non-regular output path: ${destPath}`);
    fs.writeFileSync(fd, content, 'utf8');
  } finally { if (fd !== null) fs.closeSync(fd); }
}

function parseArgs(argv) {
  const opts = { target: '.', format: 'json', out: null, signKey: null, strict: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (a === '--strict') { opts.strict = true; continue; }
    const eq = a.indexOf('='); const flag = eq > 0 ? a.slice(0, eq) : a;
    if (Object.prototype.hasOwnProperty.call(VALUE_FLAGS, flag)) {
      const val = eq > 0 ? a.slice(eq + 1) : argv[++i];
      if (!val || (eq < 0 && val.startsWith('--'))) throw new Error(`Missing value for ${flag}`);
      opts[VALUE_FLAGS[flag]] = val; continue;
    }
    throw new Error(`Unknown option: ${a}`);
  }
  if (!['json', 'md', 'sarif'].includes(opts.format)) throw new Error(`Unsupported format: ${opts.format}`);
  return opts;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { process.stderr.write(`[gatetest-fw-audit] ${err.message}\n${USAGE}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  try {
    let privateKeyPem = null;
    if (opts.signKey) {
      const keyRes = readBoundedNoFollow(path.resolve(opts.signKey), 64 * 1024);
      if (!keyRes.ok) throw new Error(`Signing key error: ${keyRes.reason}`);
      privateKeyPem = keyRes.text;
    }
    const report = auditFirewallPerimeter(opts.target, privateKeyPem ? { privateKeyPem } : {});
    const output = opts.format === 'md' ? formatMarkdown(report) : `${JSON.stringify(opts.format === 'sarif' ? formatSarif(report) : report, null, 2)}\n`;
    if (opts.out) writeNoFollow(opts.out, output);
    process.stdout.write(output);
    if (report.status === 'NOT CHECKED' || report.status === 'NOT_CHECKED') return 2;
    return (report.status === 'BLOCKED' || (report.status === 'ADVISORY' && opts.strict)) ? 1 : 0;
  } catch (err) { process.stderr.write(`[gatetest-fw-audit] ${err && err.message ? err.message : String(err)}\n`); return 2; }
}

process.exitCode = main();
