#!/usr/bin/env node
'use strict';

/** GateTest Offline OCI Hardening & Provenance Attestor CLI (`gatetest-oci-attest`). */
const fs = require('node:fs');
const path = require('node:path');
const { auditOciBuildDir, verifyOciAttestation } = require('../src/core/oci-hardening-attestor');

const USAGE = [
  'GateTest Offline OCI Hardening & Provenance Attestor',
  'Usage:',
  '  gatetest-oci-attest [--dir <dir>] [--sign-key <priv.pem>] [--out <out.json>] [--json]',
  '  gatetest-oci-attest --verify <dsse.json> --pubkey <pub.pem> [--json]',
  '  gatetest-oci-attest --help',
  'Exit codes: 0=PASSED/ADVISORY/verified, 1=BLOCKED/invalid verify, 2=NOT CHECKED/bad args/symlink refusal\n',
].join('\n');

const VALUE_FLAGS = new Set(['dir', 'sign-key', 'out', 'verify', 'pubkey']);
const BOOL_FLAGS = new Set(['json', 'help']);

function parseArgs(argv) {
  const opts = { dir: '.', json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') { opts.help = true; continue; }
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const eq = arg.indexOf('=');
    const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    if (BOOL_FLAGS.has(key)) { opts[key] = true; continue; }
    if (!VALUE_FLAGS.has(key)) throw new Error(`Unknown option: --${key}`);
    const val = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
    if (typeof val !== 'string' || val.trim() === '' || (eq < 0 && val.startsWith('--'))) throw new Error(`Option --${key} requires a value`);
    opts[key] = val.trim();
  }
  return opts;
}

function readRegularNoFollow(filePath) {
  let fd = null;
  try {
    fd = fs.openSync(path.resolve(filePath), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Not a regular file: ${filePath}`);
    return fs.readFileSync(fd, 'utf8');
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (err) { void err; } }
  }
}

const emit = (data, asJson, text) => process.stdout.write(asJson ? `${JSON.stringify(data, null, 2)}\n` : `${text}\n`);

function runVerify(opts) {
  if (!opts.pubkey) { process.stderr.write('Error: --verify requires --pubkey <pub.pem>\n'); return 2; }
  let rawEnvelope; let pubKeyPem;
  try { rawEnvelope = readRegularNoFollow(opts.verify); pubKeyPem = readRegularNoFollow(opts.pubkey); }
  catch (err) { emit({ verified: false, ok: false, status: 'not-checked', reason: err.message }, opts.json, `ERROR: ${err.message}`); return 2; }
  let parsed;
  try { parsed = JSON.parse(rawEnvelope); }
  catch (err) { emit({ verified: false, ok: false, status: 'invalid', reason: `Invalid JSON: ${err.message}` }, opts.json, `INVALID: ${err.message}`); return 1; }
  const envelope = parsed && typeof parsed === 'object' && parsed.dsse && !parsed.payloadType ? parsed.dsse : parsed;
  const result = verifyOciAttestation(envelope, pubKeyPem);
  emit(result, opts.json, `${result.verified ? 'VERIFIED' : 'INVALID'}: ${result.reason}`);
  return result.verified ? 0 : 1;
}

function main(argv) {
  let opts;
  try { opts = parseArgs(argv); }
  catch (err) { process.stderr.write(`Error: ${err.message}\n${USAGE}`); return 2; }
  if (opts.help) { process.stdout.write(USAGE); return 0; }
  if (opts.verify) return runVerify(opts);
  let privateKeyPem = null;
  if (opts['sign-key']) {
    try { privateKeyPem = readRegularNoFollow(opts['sign-key']); }
    catch (err) { process.stderr.write(`Error reading --sign-key: ${err.message}\n`); return 2; }
  }
  let result;
  try { result = auditOciBuildDir(opts.dir, { privateKeyPem }); }
  catch (err) { process.stderr.write(`Error: ${err.message}\n`); return 2; }
  if (opts.out) {
    const outPath = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, `${JSON.stringify(result.dsse || result, null, 2)}\n`, 'utf8');
  }
  emit(result, opts.json, result.markdownReport.trimEnd());
  return result.exitCode;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { main };
