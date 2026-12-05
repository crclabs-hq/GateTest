#!/usr/bin/env node
'use strict';
/** GateTest Sovereign Offline SAML 2.0 XML Metadata & SCIM Provisioning Security Auditor CLI. */
const path = require('node:path');
const { auditSamlScimSso, formatMarkdown, formatSarif, writeTextAtomicNoFollow } = require('../src/core/saml-scim-sso-auditor');

const USAGE = [
  'Usage: gatetest-sso-audit [--target <path>] [options]',
  '  --target <path>            File or directory to audit (default: .)',
  '  --format json|md|sarif     Output format (default: json)',
  '  --out <path>               Atomically write output with O_NOFOLLOW',
  '  --sign-key <pem>           Ed25519 private key PEM to attach DSSE v1 attestation',
  '  --strict                   Exit 1 on ADVISORY findings as well as BLOCKED',
  '  -h, --help                 Show this help text',
].join('\n');
const VALUE_FLAGS = Object.freeze({ '--target': 'target', '--format': 'format', '--out': 'out', '--sign-key': 'signKey' });
const FORMATS = new Set(['json', 'md', 'sarif']);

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
    if (eq !== -1) opts[key] = arg.slice(eq + 1);
    else if (i + 1 < argv.length) opts[key] = argv[++i];
    else throw new Error(`Missing value for ${flag}`);
  }
  if (!FORMATS.has(opts.format)) throw new Error(`Unsupported --format "${opts.format}"; expected json|md|sarif`);
  return opts;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { process.stderr.write(`[gatetest-sso-audit] ${err.message}\n${USAGE}\n`); process.exit(2); }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); process.exit(0); }
  let report; let rendered;
  try {
    report = auditSamlScimSso(path.resolve(opts.target), { signKeyPath: opts.signKey ? path.resolve(opts.signKey) : null });
    rendered = opts.format === 'md' ? formatMarkdown(report) : `${JSON.stringify(opts.format === 'sarif' ? formatSarif(report) : report, null, 2)}\n`;
    if (opts.out) writeTextAtomicNoFollow(path.resolve(opts.out), rendered);
  } catch (err) { process.stderr.write(`[gatetest-sso-audit] ${err.message || String(err)}\n`); process.exit(2); }
  process.stdout.write(rendered);
  process.exitCode = (report.status === 'NOT CHECKED' || report.status === 'NOT_CHECKED')
    ? 2
    : (report.status === 'BLOCKED' || (report.status === 'ADVISORY' && opts.strict) ? 1 : 0);
}

main();
