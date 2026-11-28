#!/usr/bin/env node
'use strict';
/** GateTest Offline gRPC / Protobuf & RPC Service Security Posture CLI. */
const fs = require('node:fs');
const path = require('node:path');
const { auditGrpcTarget, formatMarkdown, formatSarif, readRegularFileNoFollow, MAX_KEY_BYTES } = require('../src/core/grpc-proto-auditor');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const VALID_FORMATS = new Set(['json', 'md', 'sarif']);
const VALUE_FLAGS = Object.freeze({ '--target': 'target', '--format': 'format', '--out': 'out', '--sign-key': 'signKey' });
const USAGE = [
  'Usage: gatetest-grpc-audit [--target <path>] [--format json|md|sarif] [--out <path>] [--sign-key <pem>] [--strict] [-h|--help]',
  '  --target <path>        Target file or directory (default: .)',
  '  --format json|md|sarif Output format (default: json)',
  '  --out <path>           Write formatted output with O_NOFOLLOW',
  '  --sign-key <pem>       Ed25519 private key PEM for DSSE v1 signature',
  '  --strict               Exit 1 on ADVISORY as well as BLOCKED',
].join('\n');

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
  if (!VALID_FORMATS.has(opts.format)) throw new Error(`Unsupported --format "${opts.format}" (expected json|md|sarif)`);
  return opts;
}

function writeOutNoFollow(destPath, text) {
  const resolved = path.resolve(destPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  let fd = null;
  try {
    fd = fs.openSync(resolved, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | O_NOFOLLOW, 0o644);
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Refused non-regular output path: ${destPath}`);
    fs.writeFileSync(fd, text, 'utf8');
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch (err) { void err; } } }
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { process.stderr.write(`[gatetest-grpc-audit] ${err.message}\n${USAGE}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  try {
    let privateKeyPem = null;
    if (opts.signKey) {
      const k = readRegularFileNoFollow(path.resolve(opts.signKey), MAX_KEY_BYTES);
      if (!k.ok) throw new Error(`--sign-key error: ${k.reason}`);
      privateKeyPem = k.buf.toString('utf8');
    }
    const report = auditGrpcTarget(opts.target, privateKeyPem ? { privateKeyPem } : {});
    const output = opts.format === 'md'
      ? formatMarkdown(report)
      : (opts.format === 'sarif' ? `${JSON.stringify(formatSarif(report), null, 2)}\n` : `${JSON.stringify(report, null, 2)}\n`);
    if (opts.out) writeOutNoFollow(opts.out, output);
    process.stdout.write(output);
    return report.status === 'BLOCKED' || (opts.strict && report.status === 'ADVISORY') ? 1 : 0;
  } catch (err) {
    process.stderr.write(`[gatetest-grpc-audit] ${err && err.message ? err.message : String(err)}\n`);
    return 2;
  }
}

process.exit(main());
