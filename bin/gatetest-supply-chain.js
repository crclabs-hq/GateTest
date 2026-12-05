#!/usr/bin/env node
'use strict';

/** Offline Polyglot Supply-Chain Lockfile Auditor & Ed25519 DSSE CLI. */

const fs = require('node:fs');
const path = require('node:path');
const { auditSupplyChainDir, verifySupplyChainDsse } = require('../src/core/supply-chain-lock-audit');

const USAGE = [
  'Usage: gatetest-supply-chain [options]',
  '  --dir <dir>            Target directory to audit (default: .)',
  '  --strict-integrity     Upgrade missing lockfile integrity hashes to BLOCKED',
  '  --sign-key <priv.pem>  Sign audit report as Ed25519 DSSE v1 attestation',
  '  --out <out.json>       Write JSON output atomically (O_NOFOLLOW)',
  '  --verify <dsse.json>   Verify a DSSE v1 attestation envelope',
  '  --pubkey <pub.pem>     Ed25519 public key PEM for --verify',
  '  --json | --help        Emit JSON output or show help',
].join('\n');

function readRegularNoFollow(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Not a regular file: ${filePath}`);
    return fs.readFileSync(fd, 'utf8');
  } catch (err) {
    throw err && err.code === 'ELOOP' ? new Error(`Symlink refused: ${filePath}`) : err;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* error-ok: fd close */ } }
  }
}

function writeRegularNoFollow(filePath, content) {
  fs.mkdirSync(path.dirname(path.resolve(filePath)), { recursive: true });
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0), 0o600);
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Refusing non-regular output target: ${filePath}`);
    fs.writeFileSync(fd, content, 'utf8');
  } catch (err) {
    throw err && err.code === 'ELOOP' ? new Error(`Symlink output target refused: ${filePath}`) : err;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* error-ok: fd close */ } }
  }
}

function parseArgs(argv) {
  const opts = { dir: '.', strictIntegrity: false, signKey: null, out: null, verify: null, pubkey: null, json: false, help: false };
  const val = (flag, idx) => {
    if (idx + 1 >= argv.length || argv[idx + 1].startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return argv[idx + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') opts.help = true;
    else if (a === '--strict-integrity') opts.strictIntegrity = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--dir') { opts.dir = val(a, i); i += 1; }
    else if (a === '--sign-key') { opts.signKey = val(a, i); i += 1; }
    else if (a === '--out') { opts.out = val(a, i); i += 1; }
    else if (a === '--verify') { opts.verify = val(a, i); i += 1; }
    else if (a === '--pubkey') { opts.pubkey = val(a, i); i += 1; }
    else throw new Error(`Unknown option: ${a}`);
  }
  return opts;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { process.stderr.write(`${err.message}\n${USAGE}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  if (opts.verify) {
    if (!opts.pubkey) { process.stderr.write('--verify requires --pubkey <pub.pem>\n'); return 2; }
    let parsed; let pubPem;
    try { parsed = JSON.parse(readRegularNoFollow(opts.verify)); pubPem = readRegularNoFollow(opts.pubkey); }
    catch (err) { process.stderr.write(`${err.message}\n`); return 2; }
    const res = verifySupplyChainDsse(parsed && parsed.dsse && !parsed.payloadType ? parsed.dsse : parsed, pubPem);
    process.stdout.write(opts.json ? `${JSON.stringify(res, null, 2)}\n` : `${res.verified ? 'VERIFIED' : 'INVALID'}: ${res.reason}\n`);
    return res.verified ? 0 : 1;
  }
  let privateKeyPem = null;
  if (opts.signKey) { try { privateKeyPem = readRegularNoFollow(opts.signKey); } catch (err) { process.stderr.write(`${err.message}\n`); return 2; } }
  const report = auditSupplyChainDir(opts.dir, { strictIntegrity: opts.strictIntegrity, privateKeyPem });
  if (opts.out) { try { writeRegularNoFollow(opts.out, `${JSON.stringify(report, null, 2)}\n`); } catch (err) { process.stderr.write(`${err.message}\n`); return 2; } }
  process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : report.markdownReport);
  return report.exitCode;
}

process.exitCode = main();
