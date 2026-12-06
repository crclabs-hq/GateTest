#!/usr/bin/env node
'use strict';

/** Offline HIPAA Security Rule (45 CFR §164.312) Technical-Safeguards Evidence Auditor CLI (`gatetest-hipaa-audit`). */

const { auditHipaaSafeguards, toSarif, verifyHipaaAuditEnvelope, readRegularFileNoFollow, atomicWriteNoFollow, DISCLAIMER } = require('../src/core/hipaa-safeguards-audit');

const USAGE = [
  'Usage: gatetest-hipaa-audit [--dir <path>] [--file <path>...] [--sign-key <priv.pem>] [--out <path>] [--sarif <path>] [--verify <dsse.json> --pubkey <pub.pem>] [--json] [--help]',
  DISCLAIMER,
  'A safeguard reads PASSED only when a positive signal for it was found (file:line shown); otherwise NOT CHECKED. Findings are ADVISORY unless the rule has proven standing in website/app/data/rule-standing.json. JSON files with comments (JSONC) are read.',
].join('\n');
const VALUE_FLAGS = new Map([['--dir', 'dir'], ['--sign-key', 'signKey'], ['--out', 'out'], ['--sarif', 'sarif'], ['--verify', 'verify'], ['--pubkey', 'pubkey']]);

function parseArgs(argv) {
  const opts = { dir: null, files: [], signKey: null, out: null, sarif: null, verify: null, pubkey: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]; const next = argv[i + 1];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--file') { if (!next || next.startsWith('--')) return { error: 'Missing value for --file' }; opts.files.push(next); i += 1; }
    else if (VALUE_FLAGS.has(arg)) { if (!next || next.startsWith('--')) return { error: `Missing value for ${arg}` }; opts[VALUE_FLAGS.get(arg)] = next; i += 1; }
    else return { error: `Unknown argument: ${arg}` };
  }
  return opts;
}

const emit = (asJson, payload, text, isErr = false) => {
  if (asJson) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  else (isErr ? process.stderr : process.stdout).write(`${text}\n`);
};

function runVerify(opts) {
  if (!opts.pubkey) { emit(opts.json, { verified: false, status: 'not-checked', reason: '--pubkey is required with --verify' }, '[gatetest-hipaa-audit] ERROR: --pubkey is required with --verify', true); return 2; }
  const envFile = readRegularFileNoFollow(opts.verify);
  if (!envFile.ok) { emit(opts.json, { verified: false, status: 'not-checked', reason: envFile.reason }, `[gatetest-hipaa-audit] NOT CHECKED: ${envFile.reason}`, true); return 2; }
  const pubFile = readRegularFileNoFollow(opts.pubkey, 64 * 1024);
  if (!pubFile.ok) { emit(opts.json, { verified: false, status: 'not-checked', reason: pubFile.reason }, `[gatetest-hipaa-audit] NOT CHECKED: ${pubFile.reason}`, true); return 2; }
  let parsed;
  try { parsed = JSON.parse(envFile.content); } catch (err) { const r = { verified: false, ok: false, status: 'invalid', reason: `Invalid JSON: ${err.message}` }; emit(opts.json, r, `[gatetest-hipaa-audit] INVALID: ${r.reason}`, true); return 1; }
  const res = verifyHipaaAuditEnvelope(parsed && typeof parsed === 'object' && parsed.dsse && !parsed.payload ? parsed.dsse : parsed, pubFile.content);
  emit(opts.json, res, `[gatetest-hipaa-audit] ${res.verified ? 'VERIFIED' : (res.status === 'not-checked' ? 'NOT CHECKED' : 'INVALID')}: ${res.reason}`, !res.verified);
  return res.verified ? 0 : (res.status === 'not-checked' ? 2 : 1);
}

function main(argv) {
  const opts = parseArgs(argv);
  if (opts.error) { process.stderr.write(`[gatetest-hipaa-audit] ${opts.error}\n${USAGE}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  if (opts.verify) return runVerify(opts);
  if (!opts.dir && opts.files.length === 0) { process.stderr.write(`[gatetest-hipaa-audit] Provide --dir <path> or --file <path>\n${USAGE}\n`); return 2; }
  const notCheckedOut = (reason) => { emit(opts.json, { verdict: 'NOT CHECKED', exitCode: 2, reason }, `[gatetest-hipaa-audit] NOT CHECKED: ${reason}`, true); return 2; };
  let privateKeyPem = null;
  if (opts.signKey) { const k = readRegularFileNoFollow(opts.signKey, 64 * 1024); if (!k.ok) return notCheckedOut(k.reason); privateKeyPem = k.content; }
  let report;
  try { report = auditHipaaSafeguards({ dir: opts.dir, files: opts.files, privateKeyPem }); } catch (err) { return notCheckedOut(err.message); }
  if (opts.out) { const w = atomicWriteNoFollow(opts.out, `${JSON.stringify(report, null, 2)}\n`); if (!w.ok) return notCheckedOut(w.reason); }
  if (opts.sarif) { const w = atomicWriteNoFollow(opts.sarif, `${JSON.stringify(toSarif(report), null, 2)}\n`); if (!w.ok) return notCheckedOut(w.reason); }
  emit(opts.json, report, report.markdown.trimEnd(), report.exitCode !== 0);
  return report.exitCode;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { main };
