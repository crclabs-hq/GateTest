#!/usr/bin/env node
'use strict';

/** Offline IaC Policy Audit CLI (`gatetest-iac-audit`): Terraform HCL + K8s + SQL RLS. */

const fs = require('node:fs');
const path = require('node:path');
const { auditIacDirectory, verifyIacPolicyDsse } = require('../src/core/iac-policy-suite');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const USAGE = 'Usage: gatetest-iac-audit [--dir <dir>] [--sign-key <priv.pem>] [--out <out.json>] [--json]\n       gatetest-iac-audit --verify <dsse.json> --pubkey <pub.pem> [--json]';

function readNoFollow(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(path.resolve(filePath), fs.constants.O_RDONLY | O_NOFOLLOW);
    if (!fs.fstatSync(fd).isFile()) throw Object.assign(new Error(`Not a regular file: ${filePath}`), { code: 'EINVAL' });
    return fs.readFileSync(fd, 'utf8');
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch (err) { void err; } } }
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

function parseArgs(argv) {
  const opts = { dir: '.', signKey: null, out: null, verify: null, pubkey: null, json: false, help: false };
  const map = { '--dir': 'dir', '--sign-key': 'signKey', '--out': 'out', '--verify': 'verify', '--pubkey': 'pubkey' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (a === '--json') { opts.json = true; continue; }
    const eq = a.indexOf('=');
    const flag = eq > 0 ? a.slice(0, eq) : a;
    if (Object.prototype.hasOwnProperty.call(map, flag)) {
      const val = eq > 0 ? a.slice(eq + 1) : argv[++i];
      if (!val || (eq < 0 && val.startsWith('--'))) throw new Error(`Missing value for ${flag}`);
      opts[map[flag]] = val; continue;
    }
    throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { process.stderr.write(`${err.message}\n${USAGE}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  try {
    if (opts.verify) {
      if (!opts.pubkey) { process.stderr.write(`--pubkey is required with --verify\n${USAGE}\n`); return 2; }
      const raw = readNoFollow(opts.verify);
      const pubPem = readNoFollow(opts.pubkey);
      let parsed;
      try { parsed = JSON.parse(raw); } catch (err) {
        const out = { verified: false, ok: false, status: 'invalid', reason: `Invalid JSON: ${err.message}` };
        process.stdout.write(opts.json ? `${JSON.stringify(out, null, 2)}\n` : `INVALID: ${out.reason}\n`); return 1;
      }
      const env = parsed && parsed.dsse && typeof parsed.dsse === 'object' ? parsed.dsse : parsed;
      const res = verifyIacPolicyDsse(env, pubPem);
      process.stdout.write(opts.json ? `${JSON.stringify(res, null, 2)}\n` : `${res.verified ? 'VERIFIED' : 'INVALID'}: ${res.reason}\n`);
      return res.verified ? 0 : (res.status === 'not-checked' ? 2 : 1);
    }
    const privateKeyPem = opts.signKey ? readNoFollow(opts.signKey) : null;
    const report = auditIacDirectory(opts.dir, privateKeyPem ? { privateKeyPem } : {});
    if (opts.out) writeNoFollow(opts.out, `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : `${report.markdownReport}\n`);
    return report.verdict === 'BLOCKED' ? 1 : (report.verdict === 'NOT CHECKED' ? 2 : 0);
  } catch (err) {
    const msg = err && err.code === 'ELOOP' ? 'Symlink refused (O_NOFOLLOW)' : (err && err.message ? err.message : String(err));
    process.stderr.write(`gatetest-iac-audit error: ${msg}\n`); return 2;
  }
}

process.exit(main());
