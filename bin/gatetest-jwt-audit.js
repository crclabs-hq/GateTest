#!/usr/bin/env node
'use strict';

/** GateTest Offline JWT, Cookie-Flag & Session-Hardening Auditor CLI. */

const fs = require('node:fs'), path = require('node:path');
const { auditTarget, formatMarkdown, formatSarif, signDsse } = require('../src/core/jwt-session-auditor');

const USAGE = [
  'Usage: gatetest-jwt-audit --target <path> [options]',
  '  --target <path>       File or directory to audit offline',
  '  --format <fmt>        Output format: json | md | sarif (default: json)',
  '  --out <path>          Write formatted output (or signed JSON) to file',
  '  --sign-key <pem>      Ed25519 private key PEM for DSSE v1 attestation',
  '  --strict              Exit 1 on ADVISORY in addition to BLOCKED',
  '  -h, --help            Show this help message',
].join('\n');

const VALID_FORMATS = new Set(['json', 'md', 'sarif']);
const VALUE_FLAGS = Object.freeze({ '--target': 'target', '--format': 'format', '--out': 'out', '--sign-key': 'signKey' });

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
  if (!opts.help && !VALID_FORMATS.has(opts.format)) throw new Error(`Invalid --format "${opts.format}"; expected json, md, or sarif`);
  return opts;
}

const die = (msg, code = 2) => { process.stderr.write(`[gatetest-jwt-audit] ${msg}\n`); process.exit(code); };

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { die(`${err.message}\n${USAGE}`, 2); }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); process.exit(0); }
  if (!opts.target) die(`--target <path> is required\n${USAGE}`, 2);

  const report = auditTarget(opts.target);
  let dsse = null;
  if (opts.signKey) {
    let keyPem;
    try { keyPem = fs.readFileSync(path.resolve(opts.signKey), 'utf8'); } catch (err) { die(`Unable to read --sign-key: ${err.message}`, 2); }
    try { dsse = signDsse(report, keyPem); } catch (err) { die(`DSSE signing failed: ${err.message}`, 2); }
  }
  const output = opts.format === 'md'
    ? `${formatMarkdown(report)}${dsse ? `\n- **DSSE Key ID:** \`${dsse.signatures[0].keyid}\`\n` : ''}\n`
    : (opts.format === 'sarif' ? `${JSON.stringify(formatSarif(report), null, 2)}\n` : `${JSON.stringify(dsse ? { ...report, dsse } : report, null, 2)}\n`);
  if (opts.out) {
    const abs = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, output, 'utf8');
  }
  process.stdout.write(output);
  process.exitCode = (report.status === 'NOT CHECKED' || report.status === 'NOT_CHECKED')
    ? 2
    : (report.status === 'BLOCKED' || (opts.strict && report.status === 'ADVISORY') ? 1 : 0);
}

main();
