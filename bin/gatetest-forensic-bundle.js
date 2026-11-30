#!/usr/bin/env node
'use strict';

/** GateTest Offline Forensic IR Packager & Chain-of-Custody Verifier CLI. */
const path = require('node:path');
const { MAX_KEY_BYTES, buildForensicBundle, verifyForensicBundle, formatMarkdown, formatSarif, readFileNoFollow, writeFileAtomicNoFollow } = require('../src/core/forensic-ir-packager');

const USAGE = [
  'Usage: gatetest-forensic-bundle --build --dir <dir> --incident <id> --collector <name> [--severity <lvl>] [--summary <txt>] [--sign-key <pem>] [--out <bundle.json>]',
  '       gatetest-forensic-bundle --verify <bundle.json> --dir <dir> [--pubkey <pem>] [--format json|md|sarif] [--strict] [--help]',
].join('\n');
const VALUE_FLAGS = Object.freeze({ '--dir': 'dir', '--incident': 'incident', '--collector': 'collector', '--severity': 'severity', '--summary': 'summary', '--sign-key': 'signKey', '--out': 'out', '--verify': 'verify', '--pubkey': 'pubkey', '--format': 'format' });
const fail = (msg, code = 2) => { process.stderr.write(`[gatetest-forensic-bundle] ${msg}\n`); process.exit(code); };

function parseArgs(argv) {
  const opts = { build: false, strict: false, help: false, format: 'json', dir: null, incident: null, collector: null, severity: 'high', summary: '', signKey: null, out: null, verify: null, pubkey: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--build') { opts.build = true; continue; }
    if (arg === '--strict') { opts.strict = true; continue; }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const key = VALUE_FLAGS[flag];
    if (!key) throw new Error(`Unknown argument: ${arg}`);
    if (eq !== -1) opts[key] = arg.slice(eq + 1);
    else if (i + 1 < argv.length) opts[key] = argv[++i];
    else throw new Error(`Missing value for ${flag}`);
  }
  if (!['json', 'md', 'sarif'].includes(opts.format)) throw new Error(`Unsupported --format "${opts.format}"`);
  return opts;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { fail(`${err.message}\n${USAGE}`, 2); }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); process.exit(0); }
  if (opts.build) {
    if (!opts.dir || !opts.incident || !opts.collector) fail('--build requires --dir, --incident, and --collector', 2);
    let signKeyPem = null;
    if (opts.signKey) { try { signKeyPem = readFileNoFollow(opts.signKey, 'signing key', MAX_KEY_BYTES).content; } catch (err) { fail(err.message, 2); } }
    const res = buildForensicBundle(path.resolve(opts.dir), { incidentId: opts.incident, collector: opts.collector, severity: opts.severity, summary: opts.summary, signKeyPem });
    if (opts.out && (res.envelope || res.manifest)) {
      try { writeFileAtomicNoFollow(path.resolve(opts.out), `${JSON.stringify(res.envelope || res.manifest, null, 2)}\n`, '--out'); } catch (err) { fail(err.message, 2); }
    }
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    process.exit(res.exitCode);
  }
  if (opts.verify) {
    if (!opts.dir) fail('--verify requires --dir <evidenceDir>', 2);
    let bundle;
    let publicKeyPem = null;
    try {
      bundle = JSON.parse(readFileNoFollow(opts.verify, 'forensic bundle').content);
      if (opts.pubkey) publicKeyPem = readFileNoFollow(opts.pubkey, 'public key', MAX_KEY_BYTES).content;
    } catch (err) { fail(err.message, 2); }
    const report = verifyForensicBundle(bundle, path.resolve(opts.dir), { publicKeyPem, strict: opts.strict });
    process.stdout.write(opts.format === 'md' ? formatMarkdown(report) : `${JSON.stringify(opts.format === 'sarif' ? formatSarif(report) : report, null, 2)}\n`);
    process.exit(report.exitCode);
  }
  fail(`Specify --build or --verify\n${USAGE}`, 2);
}

main();
