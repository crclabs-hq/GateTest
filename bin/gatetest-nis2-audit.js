#!/usr/bin/env node
'use strict';

/** GateTest Offline EU NIS2 Directive (Art. 21 & Art. 23) Readiness Auditor CLI. */

const {
  auditNis2Readiness, signNis2Envelope, verifyNis2Envelope,
  renderMarkdown, readFileNoFollow, atomicWriteNoFollow, DISCLAIMER, MANIFEST_SCHEMA_HELP,
} = require('../src/core/nis2-readiness-audit');

const VALUE_FLAGS = new Map([
  ['--dir', 'dir'], ['--now', 'now'], ['--max-training-age-days', 'maxTrainingAgeDays'],
  ['--sign-key', 'signKey'], ['--verify-envelope', 'verifyEnvelope'], ['--verify-pub', 'verifyPub'], ['--out', 'out'],
]);
const USAGE = 'Usage:\n  gatetest-nis2-audit --dir <path> [--now <iso>] [--max-training-age-days <n>] [--sign-key <pem>] [--out <file>] [--json]\n  gatetest-nis2-audit --verify-envelope <json> --verify-pub <pem> [--json]\n';

function takeValue(argv, idx, flag) {
  const eq = argv[idx].indexOf('=');
  if (eq !== -1) {
    const val = argv[idx].slice(eq + 1);
    if (!val) throw new Error(`Missing value for ${flag}`);
    return { val, next: idx };
  }
  if (idx + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
  return { val: argv[idx + 1], next: idx + 1 };
}

function parseArgs(argv) {
  const opts = { dir: null, now: undefined, maxTrainingAgeDays: undefined, signKey: null, verifyEnvelope: null, verifyPub: null, out: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (a === '--json') { opts.json = true; continue; }
    const flag = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
    if (VALUE_FLAGS.has(flag)) { const r = takeValue(argv, i, flag); opts[VALUE_FLAGS.get(flag)] = r.val; i = r.next; continue; }
    throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

const die = (msg, code = 2) => { process.stderr.write(`[gatetest-nis2-audit] ${msg}\n`); process.exit(code); };

function run() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (err) { die(`${err.message}\n${USAGE.trimEnd()}`, 2); }
  if (args.help) { process.stdout.write(`${USAGE}\n${DISCLAIMER}\nA control reads PASSED only when a manifest key declares a compliant value (file:line shown); otherwise NOT CHECKED. Findings are ADVISORY unless the rule has proven standing in website/app/data/rule-standing.json.\n${MANIFEST_SCHEMA_HELP}\n`); process.exit(0); }

  if (args.verifyEnvelope) {
    const envRead = readFileNoFollow(args.verifyEnvelope);
    if (!envRead.ok) die(envRead.reason, 2);
    const pubRead = args.verifyPub ? readFileNoFollow(args.verifyPub, 256 * 1024) : { ok: false, reason: 'Missing --verify-pub <pem>' };
    if (!pubRead.ok) die(pubRead.reason, 2);
    let envObj;
    try { envObj = JSON.parse(envRead.buf.toString('utf8')); } catch (err) { die(`Malformed DSSE JSON: ${err.message}`, 1); }
    const res = verifyNis2Envelope(envObj, pubRead.buf.toString('utf8'));
    process.stdout.write(args.json ? `${JSON.stringify(res, null, 2)}\n` : `[gatetest-nis2-audit] verify status=${res.status} verdict=${res.verdict} (${res.reason})\n`);
    process.exit(res.ok ? 0 : res.exitCode);
  }

  if (!args.dir) die(`Specify --dir <path>\n${USAGE.trimEnd()}`, 2);
  let report;
  try { report = auditNis2Readiness(args.dir, { now: args.now, maxTrainingAgeDays: args.maxTrainingAgeDays }); } catch (err) { die(err.message, 2); }

  let outputObj = report;
  if (args.signKey) {
    const keyRead = readFileNoFollow(args.signKey, 256 * 1024);
    if (!keyRead.ok) die(`Unable to read --sign-key: ${keyRead.reason}`, 2);
    try { outputObj = signNis2Envelope(report, keyRead.buf.toString('utf8')); } catch (err) { die(`Signing failed: ${err.message}`, 2); }
  }
  if (args.out) {
    try { atomicWriteNoFollow(args.out, `${JSON.stringify(outputObj, null, 2)}\n`); } catch (err) { die(`Unable to write --out: ${err.message}`, 2); }
  }
  process.stdout.write(args.json ? `${JSON.stringify(outputObj, null, 2)}\n` : renderMarkdown(report));
  process.exit(report.exitCode);
}

run();
