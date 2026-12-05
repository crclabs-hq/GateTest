#!/usr/bin/env node
'use strict';

/** GateTest Offline M-of-N Enterprise Quorum Co-Signing & Trust-Root Verification CLI. */
const {
  readRegularFileAtomic, readJsonFileAtomic, writeFileAtomic,
  signQuorumPayload, cosignQuorumEnvelope, verifyQuorumEnvelope,
} = require('../src/core/quorum-cosign-engine');

const USAGE = [
  'GateTest Offline M-of-N Quorum Co-Signing Engine (zero-egress)',
  'Usage:',
  '  gatetest-quorum-cosign sign --payload <path> --sign-key <pem> [--role <role>] [--out <path>] [--json]',
  '  gatetest-quorum-cosign cosign --envelope <path> --sign-key <pem> [--role <role>] [--out <path>] [--json]',
  '  gatetest-quorum-cosign verify --envelope <path> --trust-root <path> [--threshold <n>] [--require-role <role>]... [--json]',
  'Exit codes: 0=PASSED/signed/help, 1=BLOCKED/quorum failed, 2=NOT CHECKED/usage/IO/symlink error',
  '',
].join('\n');

const VALUE_FLAGS = { '--payload': 'payload', '--envelope': 'envelope', '--sign-key': 'signKey', '--role': 'role', '--out': 'out', '--trust-root': 'trustRoot', '--threshold': 'threshold' };

function parseArgs(argv) {
  const opts = { cmd: null, requiredRoles: [], json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (!arg.startsWith('-') && !opts.cmd) { opts.cmd = arg; continue; }
    if (arg === '--require-role' || VALUE_FLAGS[arg]) {
      const val = argv[++i];
      if (typeof val !== 'string' || !val.trim() || val.startsWith('--')) throw new Error(`Option ${arg} requires a value`);
      if (arg === '--require-role') opts.requiredRoles.push(...val.split(',').map((s) => s.trim()).filter(Boolean));
      else opts[VALUE_FLAGS[arg]] = val.trim();
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }
  return opts;
}

function writeEnvelopeOut(opts, envelope, action) {
  const jsonText = `${JSON.stringify(envelope, null, 2)}\n`;
  if (!opts.out) { process.stdout.write(jsonText); return 0; }
  const written = writeFileAtomic(opts.out, jsonText);
  const meta = { ok: true, action, outPath: written.path, sha256: written.sha256, signatures: envelope.signatures.length };
  process.stdout.write(opts.json ? `${JSON.stringify(meta, null, 2)}\n` : `[quorum-cosign] ${action} ok (${meta.signatures} signature(s)) -> ${meta.outPath}\n`);
  return 0;
}

function renderVerifySummary(report) {
  const lines = [`[quorum-cosign] verdict=${report.verdict} validSigners=${report.validSignerCount}/${report.threshold} digest=${report.verificationDigestSha256}`];
  for (const f of report.findings) lines.push(`  - [${f.severity}] ${f.ruleId}: ${f.message}`);
  for (const n of report.notChecked) lines.push(`  - [NOT CHECKED] ${n.target}: ${n.reason}`);
  return `${lines.join('\n')}\n`;
}

function main(argv = process.argv.slice(2)) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) { process.stderr.write(`Error: ${err.message}\n${USAGE}`); return 2; }
  if (opts.help) { process.stdout.write(USAGE); return 0; }
  if (!opts.cmd) { process.stderr.write(`Error: subcommand (sign|cosign|verify) is required\n${USAGE}`); return 2; }
  if (opts.cmd === 'sign' || opts.cmd === 'cosign') {
    const srcFlag = opts.cmd === 'sign' ? 'payload' : 'envelope';
    if (!opts[srcFlag] || !opts.signKey) { process.stderr.write(`Error: ${opts.cmd} requires --${srcFlag} <path> and --sign-key <pem>\n${USAGE}`); return 2; }
    const srcRes = readJsonFileAtomic(opts[srcFlag]);
    if (!srcRes.ok) { process.stderr.write(`NOT CHECKED: ${srcRes.reason}\n`); return 2; }
    const keyRes = readRegularFileAtomic(opts.signKey);
    if (!keyRes.ok) { process.stderr.write(`NOT CHECKED: ${keyRes.reason}\n`); return 2; }
    try {
      const signKeyPem = keyRes.buffer.toString('utf8');
      const env = opts.cmd === 'sign' ? signQuorumPayload({ payloadObj: srcRes.data, signKeyPem, role: opts.role || null }) : cosignQuorumEnvelope({ envelope: srcRes.data, signKeyPem, role: opts.role || null });
      return writeEnvelopeOut(opts, env, opts.cmd);
    } catch (err) { process.stderr.write(`Error: ${err.message}\n`); return err && err.code === 'QUORUM_DUPLICATE_SIGNER' ? 1 : 2; }
  }
  if (opts.cmd === 'verify') {
    if (!opts.envelope || !opts.trustRoot) { process.stderr.write(`Error: verify requires --envelope <path> and --trust-root <path>\n${USAGE}`); return 2; }
    const threshold = opts.threshold === undefined ? 2 : Number(opts.threshold);
    if (!Number.isInteger(threshold) || threshold < 1) { process.stderr.write(`Error: --threshold must be a positive integer (got "${opts.threshold}")\n`); return 2; }
    const report = verifyQuorumEnvelope({ envelope: opts.envelope, trustRoot: opts.trustRoot, threshold, requiredRoles: opts.requiredRoles });
    process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : renderVerifySummary(report));
    return report.exitCode;
  }
  process.stderr.write(`Error: Unknown subcommand "${opts.cmd}"\n${USAGE}`);
  return 2;
}

if (require.main === module) process.exitCode = main();
module.exports = { main, parseArgs };
