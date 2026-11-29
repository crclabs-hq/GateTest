#!/usr/bin/env node
'use strict';

/** GateTest 7-Year Sovereign Evidence-Vault Archiver & Merkle Verifier CLI. */
const path = require('node:path');
const { readRegularNoFollow, sealEvidenceVault, verifyEvidenceVault } = require('../src/core/evidence-vault-archiver');

const USAGE = 'GateTest 7-Year Sovereign Evidence-Vault Archiver (zero-egress)\nUsage:\n'
  + '  gatetest-evidence-vault [seal] --in-dir <dir> --out-dir <dir> [--org <name>] [--retention-years <n>] [--sign-key <priv.pem>] [--now <iso>] [--json]\n'
  + '  gatetest-evidence-vault [verify] --verify-vault <dir> [--verify-pub <pub.pem>] [--require-signature] [--allow-unsigned] [--json]\n'
  + '  gatetest-evidence-vault --help\nUnverified signature (unsigned vault, deleted DSSE, or no public key) = NOT CHECKED unless --allow-unsigned (ADVISORY).\nExit codes: 0=PASSED/ADVISORY/--help, 1=BLOCKED, 2=NOT CHECKED/usage/IO/symlink\n';
const VALUE_FLAGS = {
  '--in-dir': 'inDir', '--out-dir': 'outDir', '--org': 'org', '--retention-years': 'retentionYears',
  '--sign-key': 'signKey', '--now': 'now', '--verify-vault': 'verifyVault', '--verify-pub': 'verifyPub',
};

function parseArgs(argv) {
  const opts = { cmd: null, requireSignature: false, allowUnsigned: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (a === '--json') { opts.json = true; continue; }
    if (a === '--require-signature') { opts.requireSignature = true; continue; }
    if (a === '--allow-unsigned') { opts.allowUnsigned = true; continue; }
    if (!a.startsWith('-') && !opts.cmd && (a === 'seal' || a === 'verify')) { opts.cmd = a; continue; }
    const eq = a.indexOf('='); const flag = eq >= 0 ? a.slice(0, eq) : a;
    if (!VALUE_FLAGS[flag]) throw new Error(`Unknown option: ${a}`);
    const val = eq >= 0 ? a.slice(eq + 1) : argv[++i];
    if (typeof val !== 'string' || !val.trim() || (eq < 0 && val.startsWith('--'))) throw new Error(`Option ${flag} requires a value`);
    opts[VALUE_FLAGS[flag]] = val.trim();
  }
  return opts;
}

const emit = (data, asJson, line) => process.stdout.write(asJson ? `${JSON.stringify(data, null, 2)}\n` : `${line}\n`);
const readKey = (flag, file) => {
  if (!file) return { ok: true, pem: undefined };
  const k = readRegularNoFollow(path.resolve(file), null, 256 * 1024);
  return k.ok ? { ok: true, pem: k.buf.toString('utf8') } : { ok: false, msg: `NOT CHECKED: ${flag} ${k.reason}\n` };
};

function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) { process.stderr.write(`Error: ${err.message}\n${USAGE}`); return 2; }
  if (opts.help) { process.stdout.write(USAGE); return 0; }
  if (opts.cmd === 'verify' || opts.verifyVault) {
    if (!opts.verifyVault || opts.inDir || opts.outDir) { process.stderr.write(`Error: verify requires --verify-vault <dir>\n${USAGE}`); return 2; }
    const pub = readKey('--verify-pub', opts.verifyPub);
    if (!pub.ok) { process.stderr.write(pub.msg); return 2; }
    const res = verifyEvidenceVault({ vaultDir: opts.verifyVault, verifyPubPem: pub.pem, requireSignature: opts.requireSignature, allowUnsigned: opts.allowUnsigned });
    emit(res, opts.json, `[gatetest-evidence-vault] verify verdict=${res.verdict} files=${res.verifiedFiles.length}/${res.fileCount || 0} sig=${res.signature.status} (${res.reason})`);
    return res.exitCode;
  }
  if (!opts.inDir || !opts.outDir) { process.stderr.write(`Error: seal requires --in-dir <dir> and --out-dir <dir>\n${USAGE}`); return 2; }
  const priv = readKey('--sign-key', opts.signKey);
  if (!priv.ok) { process.stderr.write(priv.msg); return 2; }
  const res = sealEvidenceVault({ inDir: opts.inDir, outDir: opts.outDir, retentionYears: opts.retentionYears !== undefined ? Number(opts.retentionYears) : 7, org: opts.org, signKeyPem: priv.pem, now: opts.now });
  emit(res, opts.json, `[gatetest-evidence-vault] seal verdict=${res.verdict} files=${res.fileCount} root=${res.merkleRootSha256 || 'none'} (${res.reason})`);
  return res.exitCode;
}

if (require.main === module) process.exitCode = main();
module.exports = { main, parseArgs };
