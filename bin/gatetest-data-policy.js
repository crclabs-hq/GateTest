#!/usr/bin/env node
'use strict';

/** GateTest Offline Data-Classification, Retention & Sovereignty Policy Auditor CLI. */

const path = require('node:path');
const { auditDataRetentionPolicies, formatMarkdown, formatSarif, readRegularFileNoFollow, writeFileNoFollow } = require('../src/core/data-retention-policy-auditor');

const USAGE = [
  'Usage: gatetest-data-policy [--target <path>] [options]',
  '  --target <path>        File or directory to audit (default: .)',
  '  --format json|md|sarif Output format (default: json)',
  '  --out <path>           Write formatted output to file (O_NOFOLLOW)',
  '  --sign-key <pem>       Ed25519 private key PEM path for DSSE v1 attestation',
  '  --strict               Exit 1 on ADVISORY findings as well as BLOCKED',
  '  -h, --help             Show this help message',
].join('\n');

const VALUE_FLAGS = Object.freeze({ '--target': 'target', '--format': 'format', '--out': 'out', '--sign-key': 'signKey' });

function parseArgs(argv) {
  const opts = { target: '.', format: 'json', out: null, signKey: null, strict: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--strict') { opts.strict = true; continue; }
    const eq = arg.indexOf('=');
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const key = VALUE_FLAGS[flag];
    if (!key) throw new Error(`Unknown argument: ${arg}`);
    const val = eq !== -1 ? arg.slice(eq + 1) : argv[++i];
    if (!val || (eq === -1 && val.startsWith('--'))) throw new Error(`Missing value for ${flag}`);
    opts[key] = val;
  }
  if (!['json', 'md', 'sarif'].includes(opts.format)) throw new Error(`Unsupported format: ${opts.format}`);
  return opts;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { process.stderr.write(`[gatetest-data-policy] ${err.message}\n${USAGE}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  try {
    let privateKeyPem = null;
    if (opts.signKey) {
      const keyRead = readRegularFileNoFollow(path.resolve(opts.signKey), 64 * 1024);
      if (!keyRead.ok) throw new Error(`Cannot read --sign-key: ${keyRead.reason}`);
      privateKeyPem = keyRead.content;
    }
    const report = auditDataRetentionPolicies(opts.target, privateKeyPem ? { privateKeyPem } : {});
    const rendered = opts.format === 'md'
      ? formatMarkdown(report)
      : (opts.format === 'sarif' ? `${JSON.stringify(formatSarif(report), null, 2)}\n` : `${JSON.stringify(report, null, 2)}\n`);
    if (opts.out) writeFileNoFollow(opts.out, rendered);
    process.stdout.write(rendered);
    if (report.status === 'NOT CHECKED' || report.status === 'NOT_CHECKED') return 2;
    if (report.status === 'BLOCKED' || (report.status === 'ADVISORY' && opts.strict)) return 1;
    return 0;
  } catch (err) {
    process.stderr.write(`[gatetest-data-policy] ${err.message || String(err)}\n`);
    return 2;
  }
}

process.exitCode = main();
