#!/usr/bin/env node
'use strict';

/** GateTest Offline OpenAPI 3.x / Swagger 2.0 Security Posture Auditor CLI. */

const path = require('node:path');
const { MAX_KEY_BYTES, auditOpenApiFile, verifyOpenApiAuditDsse, readFileNoFollow, writeFileAtomicNoFollow } = require('../src/core/openapi-security-auditor');

const USAGE = [
  'Usage: gatetest-api-audit --spec <openapi.yaml|json> [--sign-key <priv.pem>] [--out <out.json>] [--json]',
  '       gatetest-api-audit --verify <dsse.json> --pubkey <pub.pem> [--json]',
  'Options:',
  '  --spec <path>      OpenAPI 3.x / Swagger 2.0 JSON or YAML file',
  '  --sign-key <pem>   Ed25519 private key PEM for DSSE v1 attestation',
  '  --out <path>       Write JSON result atomically (refuses symlinks)',
  '  --verify <path>    Verify a DSSE v1 envelope or signed audit JSON file',
  '  --pubkey <pem>     Ed25519 public key PEM for --verify',
  '  --json             Emit machine-readable JSON to stdout',
  '  -h, --help         Show this help message',
].join('\n');

const VALUE_FLAGS = Object.freeze({ '--spec': 'spec', '--sign-key': 'signKey', '--out': 'out', '--verify': 'verify', '--pubkey': 'pubkey' });

function parseArgs(argv) {
  const opts = { spec: null, signKey: null, out: null, verify: null, pubkey: null, json: false, help: false };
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

function fail(opts, message, code = 'ERR_CLI', exitCode = 2) {
  if (opts.json) process.stdout.write(`${JSON.stringify({ ok: false, verdict: 'NOT CHECKED', error: message, code }, null, 2)}\n`);
  else process.stderr.write(`[gatetest-api-audit] ${message}\n`);
  process.exit(exitCode);
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) {
    process.stderr.write(`[gatetest-api-audit] ${err.message}\n${USAGE}\n`);
    process.exit(2);
  }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); process.exit(0); }

  if (opts.verify) {
    if (!opts.pubkey) fail(opts, '--pubkey is required with --verify', 'ERR_ARGS', 2);
    let parsed;
    let pubPem;
    try {
      parsed = JSON.parse(readFileNoFollow(opts.verify, 'DSSE envelope').content);
      pubPem = readFileNoFollow(opts.pubkey, 'public key', MAX_KEY_BYTES).content;
    } catch (err) { fail(opts, err.message || String(err), err.code || 'ERR_VERIFY_IO', 2); }
    const res = verifyOpenApiAuditDsse(parsed && parsed.dsse ? parsed.dsse : parsed, pubPem);
    process.stdout.write(opts.json ? `${JSON.stringify(res, null, 2)}\n` : `${res.verified ? 'VERIFIED' : 'INVALID'}: ${res.reason}\n`);
    process.exit(res.verified ? 0 : 1);
  }

  if (!opts.spec) { process.stderr.write(`[gatetest-api-audit] --spec is required\n${USAGE}\n`); process.exit(2); }
  let signKeyPem = null;
  if (opts.signKey) {
    try { signKeyPem = readFileNoFollow(opts.signKey, 'signing key', MAX_KEY_BYTES).content; } catch (err) { fail(opts, err.message || String(err), err.code || 'ERR_SIGN_KEY', 2); }
  }
  let result;
  try { result = auditOpenApiFile(path.resolve(opts.spec), { signKeyPem }); } catch (err) { fail(opts, err.message || String(err), err.code || 'ERR_AUDIT', 2); }
  if (opts.out) {
    try { writeFileAtomicNoFollow(path.resolve(opts.out), `${JSON.stringify(result, null, 2)}\n`, '--out'); } catch (err) { fail(opts, err.message || String(err), err.code || 'ERR_WRITE_OUT', 2); }
  }
  process.stdout.write(opts.json ? `${JSON.stringify(result, null, 2)}\n` : result.markdownReport);
  process.exit(result.exitCode);
}

main();
