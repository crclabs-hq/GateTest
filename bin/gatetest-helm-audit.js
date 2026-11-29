#!/usr/bin/env node
'use strict';

/** Offline Helm Chart & Kustomize Pre-Deploy Security Posture Audit CLI. */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { auditHelmKustomize, readRegularFileNoFollow, toSarif, verifyHelmKustomizeEnvelope } = require('../src/core/helm-kustomize-auditor');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const USAGE = 'Usage: gatetest-helm-audit [--dir <dir>] [--file <path> ...] [--sign-key <priv.pem>] [--out <out.json>] [--sarif <out.sarif>] [--json]\n       gatetest-helm-audit --verify <dsse.json> --pubkey <pub.pem> [--json]';
const closeQuiet = (fd) => { if (fd !== null) { try { fs.closeSync(fd); } catch { /* error-ok: best-effort fd close */ } } };

function readNoFollow(filePath) {
  const res = readRegularFileNoFollow(path.resolve(filePath), null);
  if (!res.ok) throw Object.assign(new Error(`${filePath}: ${res.reason}`), { code: res.reason === 'symlink-refused' ? 'ELOOP' : 'EINVAL' });
  return res.content;
}

function writeAtomicNoFollow(filePath, content) {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  let probe = null;
  try {
    probe = fs.openSync(abs, fs.constants.O_RDONLY | O_NOFOLLOW);
    if (!fs.fstatSync(probe).isFile()) throw Object.assign(new Error(`Refused non-regular output: ${filePath}`), { code: 'EINVAL' });
  } catch (err) { if (!err || err.code !== 'ENOENT') throw err; } finally { closeQuiet(probe); }
  const tmp = `${abs}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o644);
    if (!fs.fstatSync(fd).isFile()) throw Object.assign(new Error(`Refused non-regular temp file: ${tmp}`), { code: 'EINVAL' });
    fs.writeFileSync(fd, content, 'utf8'); closeQuiet(fd); fd = null; fs.renameSync(tmp, abs);
  } catch (err) { closeQuiet(fd); try { fs.unlinkSync(tmp); } catch { /* error-ok: best-effort tmp cleanup */ } throw err; }
}

function parseArgs(argv) {
  const opts = { dir: null, files: [], signKey: null, out: null, sarif: null, verify: null, pubkey: null, json: false, help: false };
  const map = { '--dir': 'dir', '--sign-key': 'signKey', '--out': 'out', '--sarif': 'sarif', '--verify': 'verify', '--pubkey': 'pubkey' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (a === '--json') { opts.json = true; continue; }
    const eq = a.indexOf('='); const flag = eq > 0 ? a.slice(0, eq) : a;
    if (flag !== '--file' && !Object.prototype.hasOwnProperty.call(map, flag)) throw new Error(`Unknown option: ${a}`);
    const val = eq > 0 ? a.slice(eq + 1) : argv[++i];
    if (!val || (eq < 0 && val.startsWith('--'))) throw new Error(`Missing value for ${flag}`);
    if (flag === '--file') opts.files.push(val); else opts[map[flag]] = val;
  }
  if (!opts.dir && !opts.files.length) opts.dir = '.';
  return opts;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { process.stderr.write(`${err.message}\n${USAGE}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  try {
    if (opts.verify) {
      if (!opts.pubkey) { process.stderr.write(`--pubkey is required with --verify\n${USAGE}\n`); return 2; }
      let parsed;
      try { parsed = JSON.parse(readNoFollow(opts.verify)); } catch (err) {
        const out = { ok: false, verified: false, status: 'invalid', reason: `Invalid JSON: ${err.message}` };
        process.stdout.write(opts.json ? `${JSON.stringify(out, null, 2)}\n` : `INVALID: ${out.reason}\n`); return 1;
      }
      const res = verifyHelmKustomizeEnvelope(parsed && parsed.dsse && typeof parsed.dsse === 'object' ? parsed.dsse : parsed, readNoFollow(opts.pubkey));
      process.stdout.write(opts.json ? `${JSON.stringify(res, null, 2)}\n` : `${res.verified ? 'VERIFIED' : 'INVALID'}: ${res.reason}\n`);
      return res.verified ? 0 : (res.status === 'not-checked' ? 2 : 1);
    }
    const report = auditHelmKustomize({ dir: opts.files.length ? null : opts.dir, files: opts.files, privateKeyPem: opts.signKey ? readNoFollow(opts.signKey) : null });
    if (opts.out) writeAtomicNoFollow(opts.out, `${JSON.stringify(report, null, 2)}\n`);
    if (opts.sarif) writeAtomicNoFollow(opts.sarif, `${JSON.stringify(toSarif(report), null, 2)}\n`);
    process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : `${report.markdownReport}\n`);
    return report.verdict === 'BLOCKED' ? 1 : (report.verdict === 'NOT CHECKED' ? 2 : 0);
  } catch (err) {
    process.stderr.write(`gatetest-helm-audit error: ${err && (err.code === 'ELOOP' || err.code === 'EMLINK') ? 'Symlink refused (O_NOFOLLOW)' : ((err && err.message) || String(err))}\n`); return 2;
  }
}
process.exit(main());
