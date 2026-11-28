#!/usr/bin/env node
'use strict';

/** GateTest Offline OAuth2/OIDC & Webhook Security Auditor CLI (`gatetest-webhook-audit`). */

const path = require('node:path');
const { auditWebhookOauth, toSarif, signWebhookOauthReport, verifyWebhookOauthEnvelope, readRegularFileNoFollow, atomicWriteNoFollow } = require('../src/core/webhook-oauth-auditor');

const USAGE = [
  'Usage: gatetest-webhook-audit [--dir <path>] [--file <path> ...] [--sign-key <priv.pem>] [--out <path>] [--sarif <path>] [--json]',
  '       gatetest-webhook-audit --verify <envelope.json> --pubkey <pub.pem> [--json] | --help',
  'Exit codes: 0=PASSED/ADVISORY/verified, 1=BLOCKED/tampered, 2=NOT CHECKED/invalid args/symlink refusal\n',
].join('\n');
const SINGLE_FLAGS = new Set(['dir', 'sign-key', 'out', 'sarif', 'verify', 'pubkey']);

function parseArgs(argv) {
  const opts = { dir: null, files: [], signKey: null, out: null, sarif: null, verify: null, pubkey: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') { opts.help = true; continue; }
    if (arg === '--json') { opts.json = true; continue; }
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const eq = arg.indexOf('=');
    const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    if (key !== 'file' && !SINGLE_FLAGS.has(key)) throw new Error(`Unknown option: --${key}`);
    const val = eq >= 0 ? arg.slice(eq + 1) : argv[++i];
    if (typeof val !== 'string' || val.trim() === '' || (eq < 0 && val.startsWith('--'))) throw new Error(`Option --${key} requires a value`);
    if (key === 'file') opts.files.push(val.trim());
    else if (key === 'sign-key') opts.signKey = val.trim();
    else opts[key] = val.trim();
  }
  return opts;
}

const emit = (asJson, data, text, err = false) => {
  (err && !asJson ? process.stderr : process.stdout).write(asJson ? `${JSON.stringify(data, null, 2)}\n` : `${text}\n`);
};

function runVerify(opts) {
  if (!opts.pubkey) { emit(opts.json, { verified: false, status: 'not-checked', reason: '--verify requires --pubkey <pub.pem>' }, 'Error: --verify requires --pubkey <pub.pem>', true); return 2; }
  const envFile = readRegularFileNoFollow(opts.verify);
  if (!envFile.ok) { emit(opts.json, { verified: false, status: 'not-checked', reason: envFile.reason }, `NOT CHECKED: ${envFile.reason}`, true); return 2; }
  const pubFile = readRegularFileNoFollow(opts.pubkey, 64 * 1024);
  if (!pubFile.ok) { emit(opts.json, { verified: false, status: 'not-checked', reason: pubFile.reason }, `NOT CHECKED: ${pubFile.reason}`, true); return 2; }
  let parsed;
  try { parsed = JSON.parse(envFile.content); }
  catch (err) { emit(opts.json, { verified: false, ok: false, status: 'invalid', reason: `Invalid JSON: ${err.message}` }, `INVALID: ${err.message}`, true); return 1; }
  const envelope = parsed && typeof parsed === 'object' && parsed.dsse && !parsed.payloadType ? parsed.dsse : parsed;
  const res = verifyWebhookOauthEnvelope(envelope, pubFile.content);
  emit(opts.json, res, `${res.verified ? 'VERIFIED' : 'INVALID'}: ${res.reason}`, !res.verified);
  return res.verified ? 0 : (res.status === 'not-checked' ? 2 : 1);
}

function main(argv) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) { process.stderr.write(`Error: ${err.message}\n${USAGE}`); return 2; }
  if (opts.help) { process.stdout.write(USAGE); return 0; }
  if (opts.verify) return runVerify(opts);
  if (!opts.dir && opts.files.length === 0) opts.dir = '.';
  let privateKeyPem = null;
  if (opts.signKey) {
    const keyFile = readRegularFileNoFollow(opts.signKey, 64 * 1024);
    if (!keyFile.ok) { emit(opts.json, { verdict: 'NOT CHECKED', exitCode: 2, reason: keyFile.reason }, `NOT CHECKED: ${keyFile.reason}`, true); return 2; }
    privateKeyPem = keyFile.content;
  }
  const report = auditWebhookOauth({ dir: opts.dir, files: opts.files });
  if (privateKeyPem && report.verdict !== 'NOT CHECKED') {
    try { report.dsse = signWebhookOauthReport(report, privateKeyPem); }
    catch (err) { emit(opts.json, { verdict: 'NOT CHECKED', exitCode: 2, reason: err.message }, `NOT CHECKED: ${err.message}`, true); return 2; }
  }
  for (const [target, payload] of [[opts.out, report.dsse || report], [opts.sarif, toSarif(report)]]) {
    if (!target) continue;
    const w = atomicWriteNoFollow(path.resolve(target), `${JSON.stringify(payload, null, 2)}\n`);
    if (!w.ok) { emit(opts.json, { verdict: 'NOT CHECKED', exitCode: 2, reason: w.reason }, `NOT CHECKED: ${w.reason}`, true); return 2; }
  }
  emit(opts.json, report, report.markdown.trimEnd());
  return report.exitCode;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { main };
