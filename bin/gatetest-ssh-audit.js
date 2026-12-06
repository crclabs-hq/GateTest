#!/usr/bin/env node
'use strict';

/** Offline SSH Daemon, Cloud-Init & Linux Sysctl Host Hardening Auditor CLI. */

const fs = require('node:fs');
const path = require('node:path');
const { auditHostConfigs, formatMarkdown, formatSarif } = require('../src/core/ssh-host-auditor');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const USAGE = 'Usage: gatetest-ssh-audit --target <path> [--format json|md|sarif] [--out <path>] [--sign-key <pem>] [--strict] [--help]';

function withNoFollowFd(filePath, flags, mode, fn) {
  let fd = null;
  try {
    fd = fs.openSync(path.resolve(filePath), flags | O_NOFOLLOW, mode);
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Not a regular file: ${filePath}`);
    return fn(fd);
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (err) { void err; /* error-ok: fd close cleanup */ } }
  }
}

const readNoFollow = (filePath) => withNoFollowFd(filePath, fs.constants.O_RDONLY, undefined, (fd) => fs.readFileSync(fd, 'utf8'));
const writeNoFollow = (filePath, content) => {
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  return withNoFollowFd(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC, 0o644, (fd) => fs.writeFileSync(fd, content, 'utf8'));
};

function parseArgs(argv) {
  const opts = { target: '.', format: 'json', out: null, signKey: null, strict: false, help: false };
  const map = { '--target': 'target', '--format': 'format', '--out': 'out', '--sign-key': 'signKey' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (a === '--strict') { opts.strict = true; continue; }
    const eq = a.indexOf('='), flag = eq > 0 ? a.slice(0, eq) : a;
    if (Object.prototype.hasOwnProperty.call(map, flag)) {
      const val = eq > 0 ? a.slice(eq + 1) : argv[++i];
      if (!val || (eq < 0 && val.startsWith('--'))) throw new Error(`Missing value for ${flag}`);
      opts[map[flag]] = val; continue;
    }
    throw new Error(`Unknown option: ${a}`);
  }
  if (!['json', 'md', 'sarif'].includes(opts.format)) throw new Error(`Invalid --format: ${opts.format}`);
  return opts;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { process.stderr.write(`${err.message}\n${USAGE}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  try {
    const report = auditHostConfigs(opts.target, opts.signKey ? { signKeyPem: readNoFollow(opts.signKey) } : {});
    const rendered = opts.format === 'md' ? `${formatMarkdown(report)}\n`
      : opts.format === 'sarif' ? `${JSON.stringify(formatSarif(report), null, 2)}\n`
        : `${JSON.stringify(report, null, 2)}\n`;
    if (opts.out) writeNoFollow(opts.out, rendered);
    process.stdout.write(rendered);
    if (report.status === 'NOT CHECKED' || report.status === 'NOT_CHECKED') return 2;
    return (report.status === 'BLOCKED' || (opts.strict && report.status === 'ADVISORY')) ? 1 : 0;
  } catch (err) {
    process.stderr.write(`gatetest-ssh-audit error: ${err && err.message ? err.message : String(err)}\n`);
    return 2;
  }
}

process.exitCode = main();
