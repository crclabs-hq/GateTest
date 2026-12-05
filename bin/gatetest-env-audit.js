#!/usr/bin/env node
'use strict';
/** GateTest Sovereign Offline Environment, .gitignore & Key-Rotation Hygiene CLI. */
const path = require('node:path');
const { auditEnvSecretsHygiene, verifyEnvHygieneDsse, readRegularFileNoFollow, writeJsonAtomicNoFollow } = require('../src/core/env-secrets-hygiene');

const USAGE = [
  'Usage: gatetest-env-audit [--dir <dir>] [options]',
  '  --dir <dir>          Target directory to audit (default: .)',
  '  --strict-rotation    Escalate stale key-rotation from ADVISORY to BLOCKED',
  '  --now <iso>          Deterministic ISO-8601 timestamp for key rotation age',
  '  --sign-key <pem>     Ed25519 private key PEM path to emit DSSE v1 attestation',
  '  --out <out.json>     Atomically write JSON report with O_NOFOLLOW',
  '  --verify <dsse.json> Verify a DSSE v1 attestation (or report with dsse)',
  '  --pubkey <pub.pem>   Ed25519 public key PEM path (required with --verify)',
  '  --json | -h, --help  JSON output / help',
].join('\n');

const VALUE_FLAGS = Object.freeze({ '--dir': 'dir', '--now': 'now', '--sign-key': 'signKey', '--out': 'out', '--verify': 'verify', '--pubkey': 'pubkey' });

function parseArgs(argv) {
  const opts = { dir: '.', strictRotation: false, now: null, signKey: null, out: null, verify: null, pubkey: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (arg === '--strict-rotation') { opts.strictRotation = true; continue; }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const key = VALUE_FLAGS[flag];
    if (!key) throw new Error(`Unknown argument: ${arg}`);
    if (eq !== -1) opts[key] = arg.slice(eq + 1);
    else if (i + 1 < argv.length) opts[key] = argv[++i];
    else throw new Error(`Missing value for ${flag}`);
  }
  return opts;
}

function runVerify(opts) {
  if (!opts.pubkey) { process.stderr.write(`[gatetest-env-audit] --pubkey is required with --verify\n${USAGE}\n`); process.exit(2); }
  const envRead = readRegularFileNoFollow(path.resolve(opts.verify));
  if (!envRead.ok) { process.stderr.write(`[gatetest-env-audit] --verify error: ${envRead.reason}\n`); process.exit(2); }
  const pubRead = readRegularFileNoFollow(path.resolve(opts.pubkey), 64 * 1024);
  if (!pubRead.ok) { process.stderr.write(`[gatetest-env-audit] --pubkey error: ${pubRead.reason}\n`); process.exit(2); }
  let parsed;
  try { parsed = JSON.parse(envRead.buf.toString('utf8')); } catch (err) {
    const res = { verified: false, ok: false, reason: `Invalid JSON: ${err.message}` };
    process.stdout.write(opts.json ? `${JSON.stringify(res, null, 2)}\n` : `INVALID: ${res.reason}\n`);
    process.exit(1);
  }
  const res = verifyEnvHygieneDsse(parsed && parsed.dsse && !parsed.payloadType ? parsed.dsse : parsed, pubRead.buf.toString('utf8'));
  process.stdout.write(opts.json ? `${JSON.stringify(res, null, 2)}\n` : `${res.verified ? 'VERIFIED' : 'INVALID'}: ${res.reason}\n`);
  process.exit(res.verified ? 0 : 1);
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { process.stderr.write(`[gatetest-env-audit] ${err.message}\n${USAGE}\n`); process.exit(2); }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); process.exit(0); }
  if (opts.verify) { runVerify(opts); return; }
  let report;
  try {
    report = auditEnvSecretsHygiene(path.resolve(opts.dir), { strictRotation: opts.strictRotation, nowIso: opts.now || undefined, signKeyPath: opts.signKey ? path.resolve(opts.signKey) : null });
    if (opts.out) writeJsonAtomicNoFollow(path.resolve(opts.out), report);
  } catch (err) {
    const payload = { ok: false, verdict: 'NOT CHECKED', error: err.message || String(err), code: err.code || 'ERR_AUDIT' };
    if (opts.json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    else process.stderr.write(`[gatetest-env-audit] ${payload.error}\n`);
    process.exit(2);
  }
  process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : report.markdownReport);
  process.exit(report.exitCode);
}

main();
