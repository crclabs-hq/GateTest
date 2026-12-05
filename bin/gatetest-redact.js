#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { redactFile, redactDirectory, safeReadFile, safeWriteFileAtomic, signRedactionCertificate, verifyRedactionCertificate } = require('../src/core/audit-evidence-redactor');
const USAGE = [
  'Usage: gatetest-redact --in <file|dir> --out <file|dir> [--salt <string>] [--cert-out <path> --sign-key <priv.pem>] [--strict-json] [--json]',
  '       gatetest-redact --verify <cert.dsse.json> --pubkey <pub.pem> [--json]',
  'Offline zero-egress audit-bundle PII/secret redactor & Ed25519 DSSE certifier.',
].join('\n');
const VALUE_FLAGS = { '--in': 'inPath', '--out': 'outPath', '--salt': 'salt', '--cert-out': 'certOut', '--sign-key': 'signKey', '--verify': 'verify', '--pubkey': 'pubkey' };

function parseArgs(argv) {
  const opts = { inPath: null, outPath: null, salt: null, certOut: null, signKey: null, verify: null, pubkey: null, strictJson: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (arg === '--strict-json') { opts.strictJson = true; continue; }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const key = VALUE_FLAGS[flag];
    if (!key) throw new Error(`Unknown argument: ${arg}`);
    const val = eq !== -1 ? arg.slice(eq + 1) : argv[++i];
    if (!val || (eq === -1 && val.startsWith('--'))) throw new Error(`Missing value for ${flag}`);
    opts[key] = val;
  }
  return opts;
}

function readRequiredUtf8(filePath, label) {
  const loaded = safeReadFile(filePath);
  if (!loaded.ok) throw new Error(`Failed to read ${label} (${filePath}): ${loaded.reason}`);
  return loaded.text;
}

function inspectInputKind(targetPath) {
  let fd;
  try {
    fd = fs.openSync(path.resolve(targetPath), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const st = fs.fstatSync(fd);
    return st.isDirectory() ? 'dir' : (st.isFile() ? 'file' : 'unsupported');
  } catch (err) {
    return err && err.code === 'ELOOP' ? 'symlink' : (err && err.code === 'ENOENT' ? 'missing' : 'unreadable');
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function main(argv) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) { process.stderr.write(`[gatetest-redact] ${err.message}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  if (opts.verify) {
    if (!opts.pubkey) { process.stderr.write('[gatetest-redact] --pubkey <pub.pem> is required with --verify\n'); return 2; }
    let envelope; let pubkeyPem;
    try {
      const parsed = JSON.parse(readRequiredUtf8(opts.verify, 'certificate'));
      envelope = parsed && typeof parsed === 'object' && parsed.dsse && !parsed.payload ? parsed.dsse : parsed;
      pubkeyPem = readRequiredUtf8(opts.pubkey, 'public key');
    } catch (err) { process.stderr.write(`[gatetest-redact] ${err.message}\n`); return 2; }
    const res = verifyRedactionCertificate(envelope, pubkeyPem);
    process.stdout.write(opts.json ? `${JSON.stringify(res, null, 2)}\n` : `${res.reason}\n`);
    return res.verified ? 0 : res.exitCode;
  }
  if (!opts.inPath || !opts.outPath) { process.stderr.write('[gatetest-redact] --in <file|dir> and --out <file|dir> are required\n'); return 2; }
  if (opts.certOut && !opts.signKey) { process.stderr.write('[gatetest-redact] --sign-key <priv.pem> is required with --cert-out\n'); return 2; }
  const kind = inspectInputKind(opts.inPath);
  const report = kind === 'dir'
    ? redactDirectory(opts.inPath, opts.outPath, { salt: opts.salt || undefined, strictJson: opts.strictJson })
    : redactFile(opts.inPath, opts.outPath, { salt: opts.salt || undefined, strictJson: opts.strictJson });
  if (opts.signKey) {
    try {
      report.certificate = signRedactionCertificate(report, readRequiredUtf8(opts.signKey, 'signing key'));
      if (opts.certOut) safeWriteFileAtomic(opts.certOut, `${JSON.stringify(report.certificate, null, 2)}\n`);
    } catch (err) { process.stderr.write(`[gatetest-redact] ${err.message}\n`); return 2; }
  }
  const summary = `[gatetest-redact] ${report.verdict} | files=${report.files.length} | redactions=${report.redactionCount} | notChecked=${report.notChecked.length}`;
  process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : `${summary}\n`);
  return report.exitCode;
}
if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { main };
