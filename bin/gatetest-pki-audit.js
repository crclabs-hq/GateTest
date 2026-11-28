#!/usr/bin/env node
'use strict';

/**
 * GateTest Offline X.509 PKI Certificate Chain & JWKS Cryptographic Posture CLI.
 * Exit codes: 0 = PASSED/ADVISORY/verified, 1 = BLOCKED/tampered, 2 = NOT CHECKED/args/symlink refusal.
 */

const {
  auditPki, toSarif, renderMarkdown, signPkiAuditReport, verifyPkiAuditEnvelope,
  readFileNoFollow, atomicWriteNoFollow,
} = require('../src/core/pki-cert-auditor');

const MULTI_FLAGS = new Map([['--file', 'files'], ['--dir', 'dirs']]);
const SINGLE_FLAGS = new Map([
  ['--host', 'host'], ['--warn-days', 'warnDays'], ['--now', 'now'], ['--sign-key', 'signKey'],
  ['--out', 'out'], ['--sarif', 'sarif'], ['--verify', 'verify'], ['--pubkey', 'pubkey'],
]);

function takeValue(argv, idx, flag) {
  const eq = argv[idx].indexOf('=');
  if (eq !== -1) {
    const v = argv[idx].slice(eq + 1);
    if (!v) throw new Error(`Missing value for ${flag}`);
    return { val: v, next: idx };
  }
  if (idx + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
  return { val: argv[idx + 1], next: idx + 1 };
}

function parseArgs(argv) {
  const opts = { files: [], dirs: [], host: null, warnDays: undefined, failExpiring: false, now: undefined, signKey: null, out: null, sarif: null, verify: null, pubkey: null, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (a === '--json') { opts.json = true; continue; }
    if (a === '--fail-expiring') { opts.failExpiring = true; continue; }
    const flag = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
    if (MULTI_FLAGS.has(flag)) { const r = takeValue(argv, i, flag); opts[MULTI_FLAGS.get(flag)].push(r.val); i = r.next; continue; }
    if (SINGLE_FLAGS.has(flag)) { const r = takeValue(argv, i, flag); opts[SINGLE_FLAGS.get(flag)] = r.val; i = r.next; continue; }
    throw new Error(`Unknown argument: ${a}`);
  }
  return opts;
}

function printUsage() {
  process.stdout.write(
    'Usage:\n'
    + '  gatetest-pki-audit --file <pem|jwks> [--dir <path>] [--host <fqdn>] [--warn-days <N>] [--fail-expiring] [--now <iso8601>] [--sign-key <pem>] [--out <path>] [--sarif <path>] [--json]\n'
    + '  gatetest-pki-audit --verify <envelope.dsse.json> --pubkey <ed25519-pub.pem> [--json]\n',
  );
}

function run() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (err) { process.stderr.write(`[gatetest-pki-audit] ${err.message}\n`); process.exit(2); }
  if (args.help) { printUsage(); process.exit(0); }

  if (args.verify) {
    const envRead = readFileNoFollow(args.verify);
    if (!envRead.ok) { process.stderr.write(`[gatetest-pki-audit] ${envRead.reason}\n`); process.exit(2); }
    const pubRead = args.pubkey ? readFileNoFollow(args.pubkey, 256 * 1024) : { ok: false, reason: 'Missing --pubkey <ed25519-pub.pem>' };
    if (!pubRead.ok) { process.stderr.write(`[gatetest-pki-audit] ${pubRead.reason}\n`); process.exit(2); }
    let envObj;
    try { envObj = JSON.parse(envRead.buf.toString('utf8')); } catch (err) { process.stderr.write(`[gatetest-pki-audit] Malformed DSSE JSON: ${err.message}\n`); process.exit(1); }
    const res = verifyPkiAuditEnvelope(envObj, pubRead.buf.toString('utf8'));
    if (args.json) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    else process.stdout.write(`[gatetest-pki-audit] verify status=${res.status} verdict=${res.verdict} (${res.reason})\n`);
    process.exit(res.ok ? 0 : res.exitCode);
  }

  if (args.files.length === 0 && args.dirs.length === 0) {
    process.stderr.write('[gatetest-pki-audit] Specify at least one --file <pem|jwks> or --dir <path>\n');
    printUsage();
    process.exit(2);
  }
  const report = auditPki({ files: args.files, dirs: args.dirs, host: args.host, warnDays: args.warnDays, failOnExpiringSoon: args.failExpiring, now: args.now });
  let outputObj = report;
  if (args.signKey) {
    const keyRead = readFileNoFollow(args.signKey, 256 * 1024);
    if (!keyRead.ok) { process.stderr.write(`[gatetest-pki-audit] Unable to read --sign-key: ${keyRead.reason}\n`); process.exit(2); }
    outputObj = signPkiAuditReport(report, keyRead.buf.toString('utf8'));
  }
  if (args.out) atomicWriteNoFollow(args.out, `${JSON.stringify(outputObj, null, 2)}\n`);
  if (args.sarif) atomicWriteNoFollow(args.sarif, `${JSON.stringify(toSarif(report), null, 2)}\n`);
  if (args.json) process.stdout.write(`${JSON.stringify(outputObj, null, 2)}\n`);
  else process.stdout.write(renderMarkdown(report));
  process.exit(report.exitCode);
}

run();
