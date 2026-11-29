#!/usr/bin/env node
'use strict';

/** Offline EU AI Act (Regulation 2024/1689) Art. 9-15 Governance Auditor CLI (`gatetest-ai-act-audit`). */

const { auditEuAiAct, toSarif, verifyEuAiActEnvelope, readRegularFileNoFollow, atomicWriteNoFollow, DISCLAIMER, MANIFEST_SCHEMA_HELP } = require('../src/core/eu-ai-act-audit');

const USAGE = [
  'Usage: gatetest-ai-act-audit [--dir <path>] [--file <path>...] [--sign-key <priv.pem>] [--out <path>] [--sarif <path>] [--verify <dsse.json> --pubkey <pub.pem>] [--json] [--help]',
  DISCLAIMER,
  'An article reads PASSED only when a manifest key declares a compliant value (file:line shown); otherwise NOT CHECKED. Findings are ADVISORY unless the rule has proven standing in website/app/data/rule-standing.json.',
  MANIFEST_SCHEMA_HELP,
].join('\n');
const VALUE_FLAGS = new Map([['--dir', 'dir'], ['--sign-key', 'signKey'], ['--out', 'out'], ['--sarif', 'sarif'], ['--verify', 'verify'], ['--pubkey', 'pubkey']]);

function parseArgs(argv) {
  const opts = { dir: null, files: [], signKey: null, out: null, sarif: null, verify: null, pubkey: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--file') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) return { error: 'Missing value for --file' };
      opts.files.push(next); i += 1;
    } else if (VALUE_FLAGS.has(arg)) {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) return { error: `Missing value for ${arg}` };
      opts[VALUE_FLAGS.get(arg)] = next; i += 1;
    } else return { error: `Unknown argument: ${arg}` };
  }
  return opts;
}

const emit = (asJson, payload, text, isErr = false) => {
  if (asJson) process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  else (isErr ? process.stderr : process.stdout).write(`${text}\n`);
};

function runVerify(opts) {
  if (!opts.pubkey) { emit(opts.json, { verified: false, status: 'not-checked', reason: '--pubkey is required with --verify' }, '[gatetest-ai-act-audit] ERROR: --pubkey is required with --verify', true); return 2; }
  const envFile = readRegularFileNoFollow(opts.verify);
  if (!envFile.ok) { emit(opts.json, { verified: false, status: 'not-checked', reason: envFile.reason }, `[gatetest-ai-act-audit] NOT CHECKED: ${envFile.reason}`, true); return 2; }
  const pubFile = readRegularFileNoFollow(opts.pubkey, 64 * 1024);
  if (!pubFile.ok) { emit(opts.json, { verified: false, status: 'not-checked', reason: pubFile.reason }, `[gatetest-ai-act-audit] NOT CHECKED: ${pubFile.reason}`, true); return 2; }
  let parsed;
  try { parsed = JSON.parse(envFile.content); } catch (err) { const r = { verified: false, ok: false, status: 'invalid', reason: `Invalid JSON: ${err.message}` }; emit(opts.json, r, `[gatetest-ai-act-audit] INVALID: ${r.reason}`, true); return 1; }
  const envelope = parsed && typeof parsed === 'object' && parsed.dsse && !parsed.payload ? parsed.dsse : parsed;
  const res = verifyEuAiActEnvelope(envelope, pubFile.content);
  emit(opts.json, res, `[gatetest-ai-act-audit] ${res.verified ? 'VERIFIED' : (res.status === 'not-checked' ? 'NOT CHECKED' : 'INVALID')}: ${res.reason}`, !res.verified);
  return res.verified ? 0 : (res.status === 'not-checked' ? 2 : 1);
}

function main(argv) {
  const opts = parseArgs(argv);
  if (opts.error) { process.stderr.write(`[gatetest-ai-act-audit] ${opts.error}\n${USAGE}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  if (opts.verify) return runVerify(opts);
  if (!opts.dir && opts.files.length === 0) { process.stderr.write(`[gatetest-ai-act-audit] Provide --dir <path> or --file <path>\n${USAGE}\n`); return 2; }
  let privateKeyPem = null;
  if (opts.signKey) {
    const keyRes = readRegularFileNoFollow(opts.signKey, 64 * 1024);
    if (!keyRes.ok) { emit(opts.json, { verdict: 'NOT CHECKED', exitCode: 2, reason: keyRes.reason }, `[gatetest-ai-act-audit] NOT CHECKED: ${keyRes.reason}`, true); return 2; }
    privateKeyPem = keyRes.content;
  }
  let report;
  try { report = auditEuAiAct({ dir: opts.dir, files: opts.files, privateKeyPem }); }
  catch (err) { emit(opts.json, { verdict: 'NOT CHECKED', exitCode: 2, reason: err.message }, `[gatetest-ai-act-audit] NOT CHECKED: ${err.message}`, true); return 2; }
  if (opts.out) {
    const w = atomicWriteNoFollow(opts.out, `${JSON.stringify(report, null, 2)}\n`);
    if (!w.ok) { emit(opts.json, { verdict: 'NOT CHECKED', exitCode: 2, reason: w.reason }, `[gatetest-ai-act-audit] NOT CHECKED: ${w.reason}`, true); return 2; }
  }
  if (opts.sarif) {
    const w = atomicWriteNoFollow(opts.sarif, `${JSON.stringify(toSarif(report), null, 2)}\n`);
    if (!w.ok) { emit(opts.json, { verdict: 'NOT CHECKED', exitCode: 2, reason: w.reason }, `[gatetest-ai-act-audit] NOT CHECKED: ${w.reason}`, true); return 2; }
  }
  emit(opts.json, report, report.markdown.trimEnd(), report.exitCode !== 0);
  return report.exitCode;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { main };
