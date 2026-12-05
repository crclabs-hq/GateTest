#!/usr/bin/env node
'use strict';

/** GateTest Offline Multi-Tool SARIF 2.1.0 Merger & Policy Evaluator CLI (zero-egress). */
const { readRegularFileAtomic, writeFileAtomic, evaluateSarifPolicy, summarizeReport, renderMarkdown, signSarifPolicyReport, verifySarifPolicyEnvelope } = require('../src/core/sarif-policy-evaluator');

const USAGE = [
  'GateTest Offline Multi-Tool SARIF 2.1.0 Policy Evaluator (zero-egress)',
  'Usage: gatetest-sarif-policy --in-dir <dir> [--policy <file>] [--merged-sarif <file>]',
  '       [--out <file>] [--sign-key <pem>] [--json] [--help]',
  '       gatetest-sarif-policy --verify-envelope <file> --verify-pub <pem> [--json]',
  'Exit codes: 0=PASSED/ADVISORY/verified, 1=BLOCKED/invalid-signature, 2=NOT CHECKED/usage/IO/symlink',
  '',
].join('\n');

const VALUE_FLAGS = { '--in-dir': 'inDir', '--policy': 'policy', '--merged-sarif': 'mergedSarif', '--out': 'out', '--sign-key': 'signKey', '--verify-envelope': 'verifyEnvelope', '--verify-pub': 'verifyPub' };

function parseArgs(argv) {
  const opts = { json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (VALUE_FLAGS[arg]) {
      const val = argv[++i];
      if (typeof val !== 'string' || !val.trim() || val.startsWith('--')) throw new Error(`Option ${arg} requires a value`);
      opts[VALUE_FLAGS[arg]] = val.trim();
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

function handleVerify(opts) {
  if (!opts.verifyPub) { process.stderr.write(`Error: --verify-pub <pem> is required with --verify-envelope\n${USAGE}`); return 2; }
  const envRead = readRegularFileAtomic(opts.verifyEnvelope);
  if (!envRead.ok) { process.stderr.write(`NOT CHECKED: ${envRead.reason}\n`); return 2; }
  const pubRead = readRegularFileAtomic(opts.verifyPub);
  if (!pubRead.ok) { process.stderr.write(`NOT CHECKED: ${pubRead.reason}\n`); return 2; }
  let parsed;
  try { parsed = JSON.parse(envRead.buffer.toString('utf8')); } catch (err) { process.stderr.write(`NOT CHECKED: Invalid JSON envelope: ${err.message}\n`); return 2; }
  const res = verifySarifPolicyEnvelope(parsed && parsed.dsse && typeof parsed.dsse === 'object' ? parsed.dsse : parsed, pubRead.buffer.toString('utf8'));
  const out = res.ok ? { ok: true, verified: true, keyId: res.keyId, verdict: res.verdict, evaluationDigestSha256: res.evaluationDigestSha256, mergedSarifSha256: res.mergedSarifSha256 } : { ok: false, verified: false, reason: res.reason };
  process.stdout.write(opts.json ? `${JSON.stringify(out, null, 2)}\n` : (res.ok ? `VERIFIED (${res.verdict}, keyId=${res.keyId})\n` : `INVALID: ${res.reason}\n`));
  return res.configError ? 2 : (res.ok ? 0 : 1);
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) { process.stderr.write(`Error: ${err.message}\n${USAGE}`); return 2; }
  if (opts.help) { process.stdout.write(USAGE); return 0; }
  if (opts.verifyEnvelope) return handleVerify(opts);
  if (!opts.inDir) { process.stderr.write(`Error: --in-dir <dir> is required\n${USAGE}`); return 2; }
  let privateKeyPem;
  if (opts.signKey) {
    const keyRes = readRegularFileAtomic(opts.signKey);
    if (!keyRes.ok) { process.stderr.write(`NOT CHECKED: ${keyRes.reason}\n`); return 2; }
    privateKeyPem = keyRes.buffer.toString('utf8');
  }
  const report = evaluateSarifPolicy(opts.inDir, { policy: opts.policy });
  let outputObj = summarizeReport(report);
  if (privateKeyPem) {
    try { outputObj = { ...outputObj, dsse: signSarifPolicyReport(report, privateKeyPem) }; }
    catch (err) { process.stderr.write(`Error signing report: ${err.message}\n`); return 2; }
  }
  try {
    if (opts.out) writeFileAtomic(opts.out, `${JSON.stringify(outputObj, null, 2)}\n`);
    if (opts.mergedSarif) writeFileAtomic(opts.mergedSarif, `${JSON.stringify(report.mergedSarif, null, 2)}\n`);
  } catch (err) { process.stderr.write(`Error writing output: ${err.message}\n`); return 2; }
  process.stdout.write(opts.json ? `${JSON.stringify(outputObj, null, 2)}\n` : renderMarkdown(report));
  return report.exitCode;
}

if (require.main === module) process.exitCode = main();
module.exports = { main, parseArgs };
