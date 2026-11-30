#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  verifyModelArtifacts, toSarif, renderMarkdown, verifyModelVerificationEnvelope, atomicWriteFile,
} = require('../src/core/model-artifact-verifier');

const USAGE = [
  'Usage: gatetest-model-verify [--dir <dir>] [--file <path>] [--manifest <path>] [--pubkey <pub.pem>]',
  '                             [--sign-key <priv.pem>] [--out <out.json>] [--sarif <out.sarif>]',
  '                             [--verify <dsse.json> --pubkey <pub.pem>] [--json] [--help]',
  'Offline zero-egress AI/ML model artifact supply-chain and binary integrity verifier.',
].join('\n');

const SINGLE_FLAGS = {
  '--manifest': 'manifest', '--pubkey': 'pubkey', '--sign-key': 'signKey',
  '--out': 'out', '--sarif': 'sarif', '--verify': 'verify',
};

function parseArgs(argv) {
  const opts = { dirs: [], files: [], manifest: null, pubkey: null, signKey: null, out: null, sarif: null, verify: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const readVal = () => {
      const val = eq !== -1 ? arg.slice(eq + 1) : argv[++i];
      if (!val || (eq === -1 && val.startsWith('--'))) throw new Error(`Missing value for ${flag}`);
      return val;
    };
    if (flag === '--dir') { opts.dirs.push(readVal()); continue; }
    if (flag === '--file') { opts.files.push(readVal()); continue; }
    const key = SINGLE_FLAGS[flag];
    if (!key) throw new Error(`Unknown argument: ${arg}`);
    opts[key] = readVal();
  }
  return opts;
}

function readUtf8NoFollow(filePath, label) {
  const resolved = path.resolve(filePath);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(resolved, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error('not a regular file');
    return fs.readFileSync(fd, 'utf8');
  } catch (err) {
    throw new Error(`Failed to read ${label} (${filePath}): ${err.message}`);
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function main(argv) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) {
    process.stderr.write(`[gatetest-model-verify] ${err.message}\n`);
    return 2;
  }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  if (opts.verify) {
    if (!opts.pubkey) { process.stderr.write('[gatetest-model-verify] --pubkey <pub.pem> is required with --verify\n'); return 2; }
    let parsed;
    let pubkeyPem;
    try {
      parsed = JSON.parse(readUtf8NoFollow(opts.verify, 'envelope'));
      pubkeyPem = readUtf8NoFollow(opts.pubkey, 'public key');
    } catch (err) {
      process.stderr.write(`[gatetest-model-verify] ${err.message}\n`);
      return 2;
    }
    const envelope = parsed && typeof parsed === 'object' && parsed.dsse && !parsed.payload ? parsed.dsse : parsed;
    const res = verifyModelVerificationEnvelope(envelope, pubkeyPem);
    process.stdout.write(opts.json ? `${JSON.stringify(res, null, 2)}\n` : `${res.reason}\n`);
    return res.verified ? 0 : 1;
  }
  let report;
  try {
    const publicKeyPem = opts.pubkey ? readUtf8NoFollow(opts.pubkey, 'public key') : null;
    const privateKeyPem = opts.signKey ? readUtf8NoFollow(opts.signKey, 'signing key') : null;
    const targets = opts.dirs.length === 0 && opts.files.length === 0 ? { dirs: ['.'], files: [] } : { dirs: opts.dirs, files: opts.files };
    report = verifyModelArtifacts(targets, { manifestPath: opts.manifest, publicKeyPem, privateKeyPem });
    if (opts.out) atomicWriteFile(opts.out, `${JSON.stringify(report, null, 2)}\n`);
    if (opts.sarif) atomicWriteFile(opts.sarif, `${JSON.stringify(toSarif(report), null, 2)}\n`);
  } catch (err) {
    process.stderr.write(`[gatetest-model-verify] ${err.message}\n`);
    return 2;
  }
  process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : `${renderMarkdown(report)}\n`);
  return report.exitCode;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { main };
