#!/usr/bin/env node
'use strict';
/** Offline NTIA / EU CRA / CycloneDX 1.6 / SPDX 2.3 SBOM & AIBOM Validator CLI. */
const { readFileAtomicNoFollow, writeFileAtomicNoFollow, validateSbomFiles, validateSbomDirectory, toSarif, verifySbomValidationEnvelope } = require('../src/core/sbom-ntia-validator');

const USAGE = [
  'Usage: gatetest-sbom-validate --file <sbom.json> [--dir <dir>] [--sign-key <priv.pem>] [--out <out.json>] [--sarif <out.sarif>] [--json]',
  '       gatetest-sbom-validate --verify <envelope.json> --pubkey <pub.pem> [--json]',
  'Exit codes: 0=PASSED/ADVISORY/verified, 1=BLOCKED/tampered, 2=NOT CHECKED/invalid args/symlink refusal\n',
].join('\n');
const VALUE_MAP = { dir: 'dir', 'sign-key': 'signKey', out: 'out', sarif: 'sarif', verify: 'verify', pubkey: 'pubkey' };

function parseArgs(argv) {
  const opts = { files: [], dir: null, signKey: null, out: null, sarif: null, verify: null, pubkey: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') { opts.help = true; continue; }
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const eq = arg.indexOf('=');
    const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    if (key === 'json' || key === 'help') { opts[key] = true; continue; }
    if (key !== 'file' && !Object.prototype.hasOwnProperty.call(VALUE_MAP, key)) throw new Error(`Unknown option: --${key}`);
    const val = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
    if (typeof val !== 'string' || !val.trim() || (eq < 0 && val.startsWith('--'))) throw new Error(`Option --${key} requires a value`);
    if (key === 'file') opts.files.push(val.trim()); else opts[VALUE_MAP[key]] = val.trim();
  }
  return opts;
}

const emit = (data, asJson, text) => process.stdout.write(asJson ? `${JSON.stringify(data, null, 2)}\n` : `${text}\n`);

function runVerify(opts) {
  if (!opts.pubkey) { process.stderr.write('Error: --verify requires --pubkey <pub.pem>\n'); return 2; }
  const envRead = readFileAtomicNoFollow(opts.verify);
  const pubRead = readFileAtomicNoFollow(opts.pubkey);
  if (!envRead.ok || !pubRead.ok) {
    const reason = !envRead.ok ? envRead.reason : pubRead.reason;
    emit({ verified: false, ok: false, status: 'not-checked', reason }, opts.json, `ERROR: ${reason}`);
    return 2;
  }
  let parsed;
  try { parsed = JSON.parse(envRead.content); } catch (err) {
    emit({ verified: false, ok: false, status: 'invalid', reason: `Invalid JSON: ${err.message}` }, opts.json, `INVALID: ${err.message}`);
    return 1;
  }
  const envelope = parsed && typeof parsed === 'object' && parsed.dsse && !parsed.payloadType ? parsed.dsse : parsed;
  const res = verifySbomValidationEnvelope(envelope, pubRead.content);
  emit(res, opts.json, `${res.verified ? 'VERIFIED' : 'INVALID'}: ${res.reason}`);
  return res.verified ? 0 : (res.status === 'not-checked' ? 2 : 1);
}

function main(argv) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) { process.stderr.write(`Error: ${err.message}\n${USAGE}`); return 2; }
  if (opts.help) { process.stdout.write(USAGE); return 0; }
  if (opts.verify) return runVerify(opts);
  if (opts.files.length === 0 && !opts.dir) { process.stderr.write(`Error: specify --file <path> or --dir <path>\n${USAGE}`); return 2; }
  let privateKeyPem = null;
  if (opts.signKey) {
    const keyRead = readFileAtomicNoFollow(opts.signKey);
    if (!keyRead.ok) { process.stderr.write(`Error reading --sign-key: ${keyRead.reason}\n`); return 2; }
    privateKeyPem = keyRead.content;
  }
  const report = opts.files.length > 0 ? validateSbomFiles(opts.files, { privateKeyPem }) : validateSbomDirectory(opts.dir, { privateKeyPem });
  try {
    if (opts.out) writeFileAtomicNoFollow(opts.out, `${JSON.stringify(report, null, 2)}\n`);
    if (opts.sarif) writeFileAtomicNoFollow(opts.sarif, `${JSON.stringify(toSarif(report), null, 2)}\n`);
  } catch (err) { process.stderr.write(`Error writing output: ${err.message}\n`); return 2; }
  emit(report, opts.json, report.markdownReport.trimEnd());
  return report.exitCode;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { main };
