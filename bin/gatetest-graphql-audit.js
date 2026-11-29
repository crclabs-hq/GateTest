#!/usr/bin/env node
'use strict';

/** GateTest Offline GraphQL SDL Schema & Server-Config Security Posture Auditor CLI. */

const path = require('node:path');
const {
  readTextSafe, writeTextAtomicNoFollow, auditGraphqlSecurity,
  toSarif, renderMarkdown, signGraphqlAuditReport, verifyGraphqlAuditEnvelope,
} = require('../src/core/graphql-security-auditor');

const USAGE = [
  'Usage: gatetest-graphql-audit [--dir <path>] [--file <path> ...] [options]',
  '  --dir <path>         Repository root directory to audit',
  '  --file <path>        Explicit GraphQL SDL or config JSON file (repeatable)',
  '  --sign-key <pem>     Ed25519 private key PEM for DSSE v1 attestation',
  '  --out <path>         Atomically write JSON report/envelope (or .md summary)',
  '  --sarif <path>       Atomically write SARIF 2.1.0 report to file',
  '  --verify <envelope>  Verify an existing DSSE v1 attestation envelope',
  '  --pubkey <pem>       Ed25519 public key PEM for --verify',
  '  --json               Emit machine-readable JSON to stdout',
  '  -h, --help           Show this help message',
].join('\n');

const VALUE_FLAGS = Object.freeze({ '--dir': 'dir', '--sign-key': 'signKey', '--out': 'out', '--sarif': 'sarif', '--verify': 'verify', '--pubkey': 'pubkey' });

function parseArgs(argv) {
  const opts = { dir: null, files: [], signKey: null, out: null, sarif: null, verify: null, pubkey: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    const eq = arg.indexOf('='), flag = eq === -1 ? arg : arg.slice(0, eq);
    const val = () => (eq !== -1 ? arg.slice(eq + 1) : (i + 1 < argv.length ? argv[++i] : (() => { throw new Error(`Missing value for ${flag}`); })()));
    if (flag === '--file') { opts.files.push(val()); continue; }
    const key = VALUE_FLAGS[flag];
    if (!key) throw new Error(`Unknown argument: ${arg}`);
    opts[key] = val();
  }
  return opts;
}

const die = (msg, code = 2) => { process.stderr.write(`[gatetest-graphql-audit] ${msg}\n`); process.exit(code); };

function runVerify(opts) {
  if (!opts.pubkey) die('--verify requires --pubkey <pem>', 2);
  const envRead = readTextSafe(path.resolve(opts.verify)), keyRead = readTextSafe(path.resolve(opts.pubkey));
  if (!envRead.ok || !keyRead.ok) die(!envRead.ok ? `Envelope: ${envRead.reason}` : `Public key: ${keyRead.reason}`, 2);
  let envelope;
  try { envelope = JSON.parse(envRead.content); } catch (err) { die(`Invalid envelope JSON: ${err.message}`, 1); }
  const res = verifyGraphqlAuditEnvelope(envelope, keyRead.content);
  process.stdout.write(opts.json ? `${JSON.stringify(res, null, 2)}\n` : `GateTest GraphQL Audit Verify: ${res.ok ? `VERIFIED (${res.verdict})` : `FAILED (${res.reason})`}\n`);
  process.exit(res.ok ? 0 : 1);
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { die(`${err.message}\n${USAGE}`, 2); }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); process.exit(0); }
  if (opts.verify) { runVerify(opts); return; }
  if (!opts.dir && !opts.files.length) die(`Provide --dir <path> or --file <path>\n${USAGE}`, 2);
  const report = auditGraphqlSecurity({ dir: opts.dir, files: opts.files });
  let envelope = null;
  if (opts.signKey) {
    const keyRead = readTextSafe(path.resolve(opts.signKey));
    if (!keyRead.ok) die(`Signing key: ${keyRead.reason}`, 2);
    try { envelope = signGraphqlAuditReport(report, keyRead.content); } catch (err) { die(`Signing failed: ${err.message}`, 2); }
  }
  try {
    if (opts.out) writeTextAtomicNoFollow(opts.out, envelope ? `${JSON.stringify(envelope, null, 2)}\n` : opts.out.endsWith('.md') ? `${renderMarkdown(report)}\n` : `${JSON.stringify(report, null, 2)}\n`);
    if (opts.sarif) writeTextAtomicNoFollow(opts.sarif, `${JSON.stringify(toSarif(report), null, 2)}\n`);
  } catch (err) { die(`Output write failed: ${err.message}`, 2); }
  process.stdout.write(opts.json ? `${JSON.stringify(envelope ? { ...report, envelope } : report, null, 2)}\n` : `${renderMarkdown(report)}\n`);
  process.exit(report.verdict === 'BLOCKED' ? 1 : report.verdict === 'NOT CHECKED' ? 2 : 0);
}

main();
