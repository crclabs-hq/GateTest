#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { verifyApplianceBundle, verifyIntakeReceiptEnvelope, renderSummary, atomicWriteFile } = require('../src/core/appliance-bundle-verifier');

const USAGE = [
  'Usage: gatetest-appliance-verify --bundle <dir> [--verify-pub <pub.pem>] [--require-signed] [--allow-unsigned]',
  '                                 [--sign-key <priv.pem>] [--out <receipt.json>] [--json]',
  '  An unverified signature (no key, or signature stripped) is NOT CHECKED (exit 2), or ADVISORY with --allow-unsigned.',
  '       gatetest-appliance-verify --verify-envelope <receipt.json> --verify-pub <pub.pem> [--json]',
].join('\n');
const VALUE_FLAGS = { '--bundle': 'bundle', '--verify-pub': 'verifyPub', '--sign-key': 'signKey', '--verify-envelope': 'verifyEnvelope', '--out': 'out' };

function parseArgs(argv) {
  const opts = { bundle: null, verifyPub: null, requireSigned: false, allowUnsigned: false, signKey: null, verifyEnvelope: null, out: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (arg === '--require-signed') { opts.requireSigned = true; continue; }
    if (arg === '--allow-unsigned') { opts.allowUnsigned = true; continue; }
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

function readUtf8NoFollow(filePath, label) {
  let fd;
  try {
    fd = fs.openSync(path.resolve(filePath), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    if (!fs.fstatSync(fd).isFile()) throw new Error('not a regular file');
    return fs.readFileSync(fd, 'utf8');
  } catch (err) { throw new Error(`Failed to read ${label} (${filePath}): ${err.message}`); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

function main(argv) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) { process.stderr.write(`[gatetest-appliance-verify] ${err.message}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  if (opts.verifyEnvelope) {
    if (!opts.verifyPub) { process.stderr.write('[gatetest-appliance-verify] --verify-pub <pub.pem> is required with --verify-envelope\n'); return 2; }
    let parsed; let pubPem;
    try {
      parsed = JSON.parse(readUtf8NoFollow(opts.verifyEnvelope, 'intake receipt envelope'));
      pubPem = readUtf8NoFollow(opts.verifyPub, 'public key');
    } catch (err) { process.stderr.write(`[gatetest-appliance-verify] ${err.message}\n`); return 2; }
    const envelope = parsed && typeof parsed === 'object' && parsed.dsse && !parsed.payload ? parsed.dsse : parsed;
    const res = verifyIntakeReceiptEnvelope(envelope, pubPem);
    process.stdout.write(opts.json ? `${JSON.stringify(res, null, 2)}\n` : `${res.reason}\n`);
    return res.verified ? 0 : 1;
  }
  if (!opts.bundle) { process.stderr.write('[gatetest-appliance-verify] --bundle <dir> or --verify-envelope <json> is required\n'); return 2; }
  let report;
  try {
    const publicKeyPem = opts.verifyPub ? readUtf8NoFollow(opts.verifyPub, 'public key') : null;
    const privateKeyPem = opts.signKey ? readUtf8NoFollow(opts.signKey, 'signing key') : null;
    report = verifyApplianceBundle(opts.bundle, { publicKeyPem, requireSigned: opts.requireSigned, allowUnsigned: opts.allowUnsigned, privateKeyPem });
    if (opts.out) atomicWriteFile(opts.out, `${JSON.stringify(report, null, 2)}\n`);
  } catch (err) { process.stderr.write(`[gatetest-appliance-verify] ${err.message}\n`); return 2; }
  process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : `${renderSummary(report)}\n`);
  return report.exitCode;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { main };
