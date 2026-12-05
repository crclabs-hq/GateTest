#!/usr/bin/env node
'use strict';

/** GateTest Continuous-Monitoring Compliance Trend & Drift Comparator CLI. */

const { MAX_KEY_BYTES, compareSnapshotFiles, verifyComplianceTrendDsse, readRegularFileNoFollow, writeFileAtomicNoFollow } = require('../src/core/compliance-trend-diff');

const USAGE = [
  'Usage: gatetest-trend [--snapshots <a.json,b.json,...> | <a.json> <b.json> ...] [options]',
  '  --snapshots <files>  Comma-separated ordered snapshot JSON files (min 2)',
  '  --sign-key <priv>    Ed25519 private key PEM to sign DSSE v1 attestation',
  '  --out <out.json>     Write JSON trend report atomically (refuses symlinks)',
  '  --verify <dsse.json> Offline-verify a signed DSSE v1 trend attestation',
  '  --pubkey <pub.pem>   Ed25519 public key PEM (required with --verify)',
  '  --json               Emit machine-readable JSON to stdout',
  '  -h, --help           Show this help message',
].join('\n');

const VALUE_FLAGS = Object.freeze({ '--snapshots': 'snapshots', '--sign-key': 'signKey', '--out': 'out', '--verify': 'verify', '--pubkey': 'pubkey' });
const emit = (opts, payload, text) => process.stdout.write(opts.json ? `${JSON.stringify(payload, null, 2)}\n` : `${text}\n`);

function parseArgs(argv) {
  const opts = { snapshots: [], signKey: null, out: null, verify: null, pubkey: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (!arg.startsWith('-')) { opts.snapshots.push(arg); continue; }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const key = VALUE_FLAGS[flag];
    if (!key) throw new Error(`Unknown argument: ${arg}`);
    const val = eq !== -1 ? arg.slice(eq + 1) : (i + 1 < argv.length ? argv[++i] : null);
    if (!val) throw new Error(`Missing value for ${flag}`);
    if (key === 'snapshots') opts.snapshots.push(...val.split(',').map((s) => s.trim()).filter(Boolean));
    else opts[key] = val;
  }
  return opts;
}

function runVerify(opts) {
  if (!opts.pubkey) { emit(opts, { ok: false, verified: false, verdict: 'NOT CHECKED', reason: '--pubkey is required with --verify' }, '[gatetest-trend] --pubkey is required with --verify'); process.exit(2); }
  const envRead = readRegularFileNoFollow(opts.verify);
  const keyRead = readRegularFileNoFollow(opts.pubkey, MAX_KEY_BYTES);
  if (!envRead.ok || !keyRead.ok) {
    const reason = !envRead.ok ? `verify input refused: ${envRead.reason}` : `pubkey refused: ${keyRead.reason}`;
    emit(opts, { ok: false, verified: false, verdict: 'NOT CHECKED', reason }, `[gatetest-trend] ${reason}`);
    process.exit(2);
  }
  let parsed;
  try { parsed = JSON.parse(envRead.content); } catch (err) {
    const res = { ok: false, verified: false, status: 'invalid', reason: `Invalid JSON: ${err.message}` };
    emit(opts, res, `[gatetest-trend] INVALID: ${res.reason}`);
    process.exit(1);
  }
  const envelope = parsed && typeof parsed === 'object' && !parsed.payloadType && parsed.dsse ? parsed.dsse : parsed;
  const result = verifyComplianceTrendDsse(envelope, keyRead.content);
  emit(opts, result, result.verified ? `VERIFIED: ${result.reason}` : `INVALID: ${result.reason}`);
  process.exit(result.verified ? 0 : 1);
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { process.stderr.write(`[gatetest-trend] ${err.message}\n${USAGE}\n`); process.exit(2); }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); process.exit(0); }
  if (opts.verify) { runVerify(opts); return; }
  if (opts.snapshots.length < 2) {
    const payload = { ok: false, verdict: 'NOT CHECKED', exitCode: 2, reason: `At least 2 snapshot files required (received ${opts.snapshots.length})` };
    emit(opts, payload, `[gatetest-trend] ${payload.reason}`);
    process.exit(2);
  }
  let privateKeyPem = null;
  if (opts.signKey) {
    const keyRead = readRegularFileNoFollow(opts.signKey, MAX_KEY_BYTES);
    if (!keyRead.ok) { emit(opts, { ok: false, verdict: 'NOT CHECKED', exitCode: 2, reason: `sign-key refused: ${keyRead.reason}` }, `[gatetest-trend] sign-key refused: ${keyRead.reason}`); process.exit(2); }
    privateKeyPem = keyRead.content;
  }
  let result;
  try {
    result = compareSnapshotFiles(opts.snapshots, { privateKeyPem });
    if (opts.out) writeFileAtomicNoFollow(opts.out, `${JSON.stringify(result, null, 2)}\n`);
  } catch (err) {
    const payload = { ok: false, verdict: 'NOT CHECKED', exitCode: 2, error: err.message || String(err), code: err.code || 'ERR_TREND' };
    emit(opts, payload, `[gatetest-trend] ${payload.error}`);
    process.exit(2);
  }
  emit(opts, result, result.markdownReport);
  process.exit(result.exitCode);
}

main();
