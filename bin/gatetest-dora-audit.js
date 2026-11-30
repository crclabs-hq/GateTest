#!/usr/bin/env node
'use strict';

/** Offline EU DORA ICT Operational-Resilience & Exit-Strategy Auditor CLI (`gatetest-dora-audit`). */
const { auditDoraResilience, signDoraEnvelope, verifyDoraEnvelope, readRegularFileNoFollow, atomicWriteNoFollow, DISCLAIMER, MANIFEST_SCHEMA_HELP } = require('../src/core/dora-ict-audit');

const USAGE = 'Usage: gatetest-dora-audit --dir <path> [--now <iso>] [--max-test-age-days <n>] [--sign-key <pem>] [--out <file>] [--json] | --verify-envelope <json> --verify-pub <pem> [--json]';
const VALUE_FLAGS = new Map([['--dir', 'dir'], ['--now', 'now'], ['--max-test-age-days', 'maxTestAgeDays'], ['--sign-key', 'signKey'], ['--verify-envelope', 'verifyEnvelope'], ['--verify-pub', 'verifyPub'], ['--out', 'out']]);

function parseArgs(argv) {
  const opts = { dir: null, now: null, maxTestAgeDays: null, signKey: null, verifyEnvelope: null, verifyPub: null, out: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--json') opts.json = true;
    else if (VALUE_FLAGS.has(arg)) {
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
  if (!opts.verifyPub) { emit(opts.json, { verified: false, ok: false, status: 'not-checked', reason: '--verify-pub is required with --verify-envelope' }, '[gatetest-dora-audit] ERROR: --verify-pub is required with --verify-envelope', true); return 2; }
  const envFile = readRegularFileNoFollow(opts.verifyEnvelope);
  if (!envFile.ok) { emit(opts.json, { verified: false, ok: false, status: 'not-checked', reason: envFile.reason }, `[gatetest-dora-audit] NOT CHECKED: ${envFile.reason}`, true); return 2; }
  const pubFile = readRegularFileNoFollow(opts.verifyPub, 64 * 1024);
  if (!pubFile.ok) { emit(opts.json, { verified: false, ok: false, status: 'not-checked', reason: pubFile.reason }, `[gatetest-dora-audit] NOT CHECKED: ${pubFile.reason}`, true); return 2; }
  let parsed;
  try { parsed = JSON.parse(envFile.content); }
  catch (err) { const r = { verified: false, ok: false, status: 'invalid', reason: `Invalid JSON: ${err.message}` }; emit(opts.json, r, `[gatetest-dora-audit] INVALID: ${r.reason}`, true); return 1; }
  const envelope = parsed && typeof parsed === 'object' && parsed.dsse && !parsed.payload ? parsed.dsse : parsed;
  const res = verifyDoraEnvelope(envelope, pubFile.content);
  emit(opts.json, res, `[gatetest-dora-audit] ${res.verified ? 'VERIFIED' : (res.status === 'not-checked' ? 'NOT CHECKED' : 'INVALID')}: ${res.reason}`, !res.verified);
  return res.verified ? 0 : (res.status === 'not-checked' ? 2 : 1);
}

function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.error) { process.stderr.write(`[gatetest-dora-audit] ${opts.error}\n${USAGE}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n${DISCLAIMER}\nA control reads PASSED only when a manifest key declares a compliant value (file:line shown); otherwise NOT CHECKED. Findings are ADVISORY unless the rule has proven standing in website/app/data/rule-standing.json.\n${MANIFEST_SCHEMA_HELP}\n`); return 0; }
  if (opts.verifyEnvelope) return runVerify(opts);
  if (!opts.dir) { process.stderr.write(`[gatetest-dora-audit] Provide --dir <path> or --verify-envelope <json>\n${USAGE}\n`); return 2; }
  let privateKeyPem = null;
  if (opts.signKey) {
    const keyRes = readRegularFileNoFollow(opts.signKey, 64 * 1024);
    if (!keyRes.ok) { emit(opts.json, { verdict: 'NOT CHECKED', exitCode: 2, reason: keyRes.reason }, `[gatetest-dora-audit] NOT CHECKED: ${keyRes.reason}`, true); return 2; }
    privateKeyPem = keyRes.content;
  }
  const auditOpts = {};
  if (opts.now !== null) auditOpts.now = opts.now;
  if (opts.maxTestAgeDays !== null) auditOpts.maxTestAgeDays = Number(opts.maxTestAgeDays);
  let report;
  try { report = auditDoraResilience(opts.dir, auditOpts); if (privateKeyPem) report.dsse = signDoraEnvelope(report, privateKeyPem); }
  catch (err) { emit(opts.json, { verdict: 'NOT CHECKED', exitCode: 2, reason: err.message }, `[gatetest-dora-audit] NOT CHECKED: ${err.message}`, true); return 2; }
  if (opts.out) {
    const w = atomicWriteNoFollow(opts.out, `${JSON.stringify(report, null, 2)}\n`);
    if (!w.ok) { emit(opts.json, { verdict: 'NOT CHECKED', exitCode: 2, reason: w.reason }, `[gatetest-dora-audit] NOT CHECKED: ${w.reason}`, true); return 2; }
  }
  emit(opts.json, report, report.markdown.trimEnd(), report.exitCode !== 0);
  return report.exitCode;
}

if (require.main === module) process.exitCode = main();
module.exports = { main, parseArgs };
