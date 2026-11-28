#!/usr/bin/env node
'use strict';

/** GateTest Offline SLSA v1.0 / v0.2 Provenance Verifier CLI. */
const {
  readRegularFileAtomic, writeFileAtomic, verifySlsaProvenance,
  toSarif, renderMarkdown, signSlsaVerificationReport,
} = require('../src/core/slsa-provenance-verifier');

const USAGE = [
  'GateTest Offline SLSA Provenance Verifier (zero-egress)',
  'Usage: gatetest-slsa-verify --provenance <path> [--artifact <path>] [--pubkey <pem>]',
  '       [--require-signature] [--allowed-builder <id>]... [--expected-repo <uri>]',
  '       [--sign-key <pem>] [--out <path>] [--sarif <path>] [--json] [--help]',
  'Exit codes: 0=PASSED/ADVISORY, 1=BLOCKED, 2=NOT CHECKED/invalid args/symlink refusal',
  '',
].join('\n');

const VALUE_FLAGS = {
  '--provenance': 'provenance', '--artifact': 'artifact', '--artifact-dir': 'artifactDir',
  '--pubkey': 'pubkey', '--expected-repo': 'expectedRepo', '--sign-key': 'signKey',
  '--out': 'out', '--sarif': 'sarif',
};

function parseArgs(argv) {
  const opts = { allowedBuilders: [], requireSignature: false, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--require-signature') { opts.requireSignature = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (arg === '--allowed-builder' || VALUE_FLAGS[arg]) {
      const val = argv[++i];
      if (typeof val !== 'string' || !val.trim() || val.startsWith('--')) throw new Error(`Option ${arg} requires a value`);
      if (arg === '--allowed-builder') opts.allowedBuilders.push(val.trim());
      else opts[VALUE_FLAGS[arg]] = val.trim();
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) { process.stderr.write(`Error: ${err.message}\n${USAGE}`); return 2; }
  if (opts.help) { process.stdout.write(USAGE); return 0; }
  if (!opts.provenance) { process.stderr.write(`Error: --provenance <path> is required\n${USAGE}`); return 2; }
  let publicKeyPem;
  let privateKeyPem;
  if (opts.pubkey) {
    const res = readRegularFileAtomic(opts.pubkey);
    if (!res.ok) { process.stderr.write(`NOT CHECKED: ${res.reason}\n`); return 2; }
    publicKeyPem = res.buffer.toString('utf8');
  }
  if (opts.signKey) {
    const res = readRegularFileAtomic(opts.signKey);
    if (!res.ok) { process.stderr.write(`NOT CHECKED: ${res.reason}\n`); return 2; }
    privateKeyPem = res.buffer.toString('utf8');
  }
  const report = verifySlsaProvenance(opts.provenance, {
    artifactPath: opts.artifact, artifactDir: opts.artifactDir, publicKeyPem,
    requireSignature: opts.requireSignature, allowedBuilders: opts.allowedBuilders, expectedRepo: opts.expectedRepo,
  });
  let outputObj = report;
  if (privateKeyPem) {
    try { outputObj = { ...report, dsse: signSlsaVerificationReport(report, privateKeyPem) }; }
    catch (err) { process.stderr.write(`Error signing report: ${err.message}\n`); return 2; }
  }
  try {
    if (opts.out) writeFileAtomic(opts.out, `${JSON.stringify(outputObj, null, 2)}\n`);
    if (opts.sarif) writeFileAtomic(opts.sarif, `${JSON.stringify(toSarif(report), null, 2)}\n`);
  } catch (err) { process.stderr.write(`Error writing output: ${err.message}\n`); return 2; }
  process.stdout.write(opts.json ? `${JSON.stringify(outputObj, null, 2)}\n` : renderMarkdown(report));
  return report.exitCode;
}

if (require.main === module) process.exitCode = main();
module.exports = { main, parseArgs };
