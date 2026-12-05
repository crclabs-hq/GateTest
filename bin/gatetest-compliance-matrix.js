#!/usr/bin/env node
'use strict';
/**
 * GateTest Offline 7-Framework Regulatory Control Evidence Matrix CLI.
 * Exit codes: 0 = PASSED/ADVISORY/verified, 1 = BLOCKED/tampered, 2 = NOT CHECKED/invalid args.
 */
const path = require('node:path');
const {
  readRegularFileAtomic, writeFileAtomic, buildComplianceEvidenceMatrix,
  renderCsv, renderMarkdown, signComplianceMatrix, verifyComplianceMatrixEnvelope,
} = require('../src/core/compliance-evidence-matrix');

const USAGE = [
  'Usage: gatetest-compliance-matrix --dir <evidence-dir> [--framework <name>] [--pubkey <pem>]',
  '       [--csv <path>] [--markdown <path>] [--out <path>] [--sign-key <pem>] [--json]',
  '       gatetest-compliance-matrix --verify <envelope> --pubkey <pem> [--json]',
].join('\n');
const VALUE_FLAGS = Object.freeze({ '--dir': 'dir', '--pubkey': 'pubkey', '--csv': 'csv', '--markdown': 'markdown', '--out': 'out', '--sign-key': 'signKey', '--verify': 'verify' });

function parseArgs(argv) {
  const opts = { dir: null, frameworks: [], pubkey: null, csv: null, markdown: null, out: null, signKey: null, verify: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (arg === '--framework') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new Error('Flag "--framework" requires a value');
      for (const f of val.split(',')) if (f.trim()) opts.frameworks.push(f.trim());
      continue;
    }
    const key = VALUE_FLAGS[arg];
    if (!key) throw new Error(`Unknown argument: ${arg}`);
    const val = argv[++i];
    if (!val || val.startsWith('--')) throw new Error(`Flag "${arg}" requires a value`);
    opts[key] = val;
  }
  return opts;
}

function readTextOrFail(filePath, label) {
  const res = readRegularFileAtomic(path.resolve(filePath));
  if (!res.ok) throw new Error(`Cannot read ${label}: ${res.reason}`);
  return res.buffer.toString('utf8');
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) { process.stderr.write(`Error: ${err.message}\n${USAGE}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  try {
    if (opts.verify) {
      if (!opts.pubkey) throw new Error('--pubkey <pem> is required with --verify');
      const res = verifyComplianceMatrixEnvelope(JSON.parse(readTextOrFail(opts.verify, '--verify')), readTextOrFail(opts.pubkey, '--pubkey'));
      process.stdout.write(opts.json ? `${JSON.stringify(res, null, 2)}\n` : `Compliance Matrix Verify: ${res.verified ? 'VERIFIED' : 'FAILED'} — ${res.reason}\n`);
      return res.verified ? 0 : (res.status === 'not-checked' ? 2 : 1);
    }
    if (!opts.dir) { process.stderr.write(`Error: Specify --dir <evidence-dir> or --verify <envelope>\n${USAGE}\n`); return 2; }
    const matrix = buildComplianceEvidenceMatrix(opts.dir, { frameworks: opts.frameworks, publicKeyPem: opts.pubkey ? readTextOrFail(opts.pubkey, '--pubkey') : null });
    if (opts.csv) writeFileAtomic(opts.csv, renderCsv(matrix));
    if (opts.markdown) writeFileAtomic(opts.markdown, renderMarkdown(matrix));
    const envelope = opts.signKey ? signComplianceMatrix(matrix, readTextOrFail(opts.signKey, '--sign-key')) : null;
    if (opts.out) writeFileAtomic(opts.out, `${JSON.stringify(envelope || matrix, null, 2)}\n`);
    process.stdout.write(opts.json ? `${JSON.stringify(envelope ? { ...matrix, signed: true, envelope } : matrix, null, 2)}\n` : `GateTest Compliance Matrix: ${matrix.reason}\n`);
    return matrix.verdict === 'BLOCKED' ? 1 : (matrix.verdict === 'NOT CHECKED' ? 2 : 0);
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    if (opts.json) process.stdout.write(`${JSON.stringify({ ok: false, verdict: 'NOT CHECKED', reason: msg }, null, 2)}\n`);
    else process.stderr.write(`NOT CHECKED: ${msg}\n`);
    return 2;
  }
}

if (require.main === module) process.exitCode = main();
module.exports = { main, parseArgs };
