#!/usr/bin/env node
'use strict';

/** GateTest Offline Polyglot Package-Registry & Dependency-Confusion Config Auditor CLI. */

const fs = require('node:fs'), path = require('node:path');
const { readTextSafe, auditPackageRegistryPolicy, formatMarkdown, formatSarif, signDsse } = require('../src/core/package-registry-policy-auditor');

const USAGE = [
  'Usage: gatetest-registry-audit --target <path> [options]',
  '  --target <path>           File or directory to audit',
  '  --format json|md|sarif    Output format (default: json)',
  '  --out <path>              Write rendered output to file',
  '  --sign-key <pem>          Ed25519 private key PEM for DSSE v1 attestation',
  '  --strict                  Exit 1 on ADVISORY findings as well as BLOCKED',
  '  -h, --help                Show this help message',
].join('\n');

const FORMATS = new Set(['json', 'md', 'sarif']);
const VALUE_FLAGS = Object.freeze({ '--target': 'target', '--format': 'format', '--out': 'out', '--sign-key': 'signKey' });
const die = (msg, code = 2) => { process.stderr.write(`[gatetest-registry-audit] ${msg}\n`); process.exit(code); };

function parseArgs(argv) {
  const opts = { target: null, format: 'json', out: null, signKey: null, strict: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--strict') { opts.strict = true; continue; }
    const eq = arg.indexOf('='), flag = eq === -1 ? arg : arg.slice(0, eq), key = VALUE_FLAGS[flag];
    if (!key) throw new Error(`Unknown argument: ${arg}`);
    const val = eq !== -1 ? arg.slice(eq + 1) : (i + 1 < argv.length ? argv[++i] : null);
    if (!val) throw new Error(`Missing value for ${flag}`);
    opts[key] = val;
  }
  opts.format = String(opts.format || 'json').toLowerCase();
  if (!FORMATS.has(opts.format)) throw new Error(`Unsupported format "${opts.format}" (expected json|md|sarif)`);
  return opts;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { die(`${err.message}\n${USAGE}`, 2); }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); process.exit(0); }
  if (!opts.target) die(`Provide --target <path>\n${USAGE}`, 2);
  const report = auditPackageRegistryPolicy(opts.target);
  let dsse = null;
  if (opts.signKey) {
    const keyRead = readTextSafe(path.resolve(opts.signKey));
    if (!keyRead.ok) die(`Signing key: ${keyRead.reason}`, 2);
    try { dsse = signDsse(report, keyRead.content); } catch (err) { die(`Signing failed: ${err.message}`, 2); }
  }
  const output = opts.format === 'md'
    ? `${formatMarkdown(report)}${dsse ? `\n- **DSSE Key ID:** \`${dsse.signatures[0].keyid}\`\n` : ''}\n`
    : opts.format === 'sarif'
      ? `${JSON.stringify(formatSarif(report), null, 2)}\n`
      : `${JSON.stringify(dsse ? { ...report, dsse } : report, null, 2)}\n`;
  if (opts.out) { const abs = path.resolve(opts.out); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, output, 'utf8'); }
  process.stdout.write(output);
  process.exitCode = (report.status === 'NOT CHECKED' || report.status === 'NOT_CHECKED')
    ? 2
    : (report.status === 'BLOCKED' || (opts.strict && report.status === 'ADVISORY') ? 1 : 0);
}

main();
