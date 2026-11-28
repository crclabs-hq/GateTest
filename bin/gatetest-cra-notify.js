#!/usr/bin/env node
'use strict';

/**
 * GateTest EU CRA Article 14 Incident & Vulnerability Notification Dossier CLI.
 * Offline, zero-egress generator and Ed25519 DSSE verifier for Regulation (EU) 2024/2847 Art. 14.
 */

const path = require('node:path');
const {
  readJsonNoFollow, readTextNoFollow, buildCraIncidentDossier, verifyCraIncidentDossier, writeCraIncidentDossier,
} = require('../src/core/cra-incident-dossier');

const USAGE = [
  'Usage:',
  '  gatetest-cra-notify --input <incident.json> [--out <dir>] [--sign-key <priv.pem>] [--json]',
  '  gatetest-cra-notify --verify <dsse.json> --pubkey <pub.pem> [--json]',
  'Options:',
  '  --input <file>     Structured EU CRA Article 14 incident JSON input',
  '  --out <dir>        Output directory for dossier JSON, Markdown brief, and DSSE envelope',
  '  --sign-key <pem>   Ed25519 private key PEM to sign DSSE v1 envelope',
  '  --verify <file>    Signed DSSE v1 dossier envelope JSON to verify offline',
  '  --pubkey <pem>     Trusted Ed25519 public key PEM for --verify',
  '  --json             Emit machine-readable JSON summary to stdout',
  '  -h, --help         Show this help message',
].join('\n');

const VALUE_FLAGS = Object.freeze({ '--input': 'input', '--out': 'outDir', '--sign-key': 'signKey', '--verify': 'verify', '--pubkey': 'pubkey' });

function parseArgs(argv) {
  const opts = { input: null, outDir: null, signKey: null, verify: null, pubkey: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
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

function failNotChecked(opts, message, code = 'ERR_CRA_NOTIFY') {
  const payload = { ok: false, verdict: 'NOT CHECKED', exitCode: 2, code, error: message };
  if (opts.json) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  else process.stderr.write(`[gatetest-cra-notify] ${message}\n`);
  process.exit(2);
}

function runVerify(opts) {
  if (!opts.pubkey) failNotChecked(opts, '--pubkey <pub.pem> is required with --verify', 'ERR_ARGS');
  const envelope = readJsonNoFollow(path.resolve(opts.verify), 'verify').value;
  const pubKeyPem = readTextNoFollow(path.resolve(opts.pubkey), 'pubkey');
  const res = verifyCraIncidentDossier(envelope, pubKeyPem);
  const out = {
    ok: res.ok, verified: res.verified, status: res.status, reason: res.reason,
    keyId: res.keyId || null, stage: res.stage || null, verdict: res.verdict || null, dossierDigestSha256: res.dossierDigestSha256 || null,
  };
  if (opts.json) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  else process.stdout.write(`EU CRA Article 14 DSSE Verify: ${res.verified ? 'VERIFIED' : 'FAILED'} — ${res.reason}\n`);
  process.exit(res.verified ? 0 : (res.status === 'not-checked' ? 2 : 1));
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) {
    process.stderr.write(`[gatetest-cra-notify] ${err.message}\n${USAGE}\n`);
    process.exit(2);
  }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); process.exit(0); }

  try {
    if (opts.verify) { runVerify(opts); return; }
    if (!opts.input) {
      process.stderr.write(`[gatetest-cra-notify] Either --input <incident.json> or --verify <dsse.json> is required\n${USAGE}\n`);
      process.exit(2);
    }
    const inputResolved = path.resolve(opts.input);
    const inputObj = readJsonNoFollow(inputResolved, 'input').value;
    const privateKeyPem = opts.signKey ? readTextNoFollow(path.resolve(opts.signKey), 'sign-key') : null;
    const result = buildCraIncidentDossier(inputObj, { privateKeyPem, baseDir: path.dirname(inputResolved) });
    const written = opts.outDir ? writeCraIncidentDossier(result, path.resolve(opts.outDir)) : null;
    const summary = {
      ok: result.ok, verdict: result.verdict, readinessState: result.readinessState, exitCode: result.exitCode,
      stage: result.dossier.stage, missingFields: result.missingFields, advisoryNotes: result.advisoryNotes,
      deadlines: result.deadlines, dossierDigestSha256: result.dossierDigestSha256, signature: result.signature, written,
    };
    if (opts.json) process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    else {
      process.stdout.write(`EU CRA Article 14 Dossier (${result.dossier.stage || 'invalid'}): ${result.verdict} [digest ${result.dossierDigestSha256.slice(0, 12)}]${written ? ` -> ${written.outDir}` : ''}\n`);
    }
    process.exit(result.exitCode);
  } catch (err) {
    failNotChecked(opts, err && err.message ? err.message : String(err), (err && err.code) || 'ERR_CRA_NOTIFY');
  }
}

main();
