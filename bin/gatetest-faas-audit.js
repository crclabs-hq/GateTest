#!/usr/bin/env node
'use strict';

/** GateTest Offline Serverless & FaaS Deployment Security Auditor CLI. */

const fs = require('node:fs'), path = require('node:path');
const { readTextSafe, auditServerless, formatMarkdown, formatSarif, signDsse } = require('../src/core/serverless-faas-auditor');

const USAGE = [
  'Usage: gatetest-faas-audit --target <path> [options]',
  '  --target <path>            File or directory with Serverless/SAM/Wrangler/Vercel configs',
  '  --format json|md|sarif     Output format (default: json)',
  '  --out <path>               Write output (or signed DSSE envelope) to file',
  '  --sign-key <pem>           Ed25519 private key PEM to sign JSON output as DSSE v1',
  '  --strict                   Exit 1 on ADVISORY in addition to BLOCKED',
  '  -h, --help                 Show this help message',
].join('\n');

const VALUE_FLAGS = Object.freeze({ '--target': 'target', '--format': 'format', '--out': 'out', '--sign-key': 'signKey' });
const VALID_FORMATS = new Set(['json', 'md', 'sarif']);
const die = (msg, code = 2) => { process.stderr.write(`[gatetest-faas-audit] ${msg}\n`); process.exit(code); };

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
  if (!VALID_FORMATS.has(opts.format)) throw new Error(`Unsupported format: ${opts.format}`);
  return opts;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { die(`${err.message}\n${USAGE}`, 2); }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); process.exit(0); }
  if (!opts.target) die(`Provide --target <path>\n${USAGE}`, 2);
  const report = auditServerless(opts.target);
  let envelope = null;
  if (opts.signKey) {
    const keyRead = readTextSafe(path.resolve(opts.signKey));
    if (!keyRead.ok) die(`Signing key: ${keyRead.reason}`, 2);
    try { envelope = signDsse(report, keyRead.content); } catch (err) { die(`Signing failed: ${err.message}`, 2); }
  }
  const output = opts.format === 'md' ? `${formatMarkdown(report)}\n`
    : opts.format === 'sarif' ? `${JSON.stringify(formatSarif(report), null, 2)}\n`
      : `${JSON.stringify(envelope || report, null, 2)}\n`;
  if (opts.out) {
    const abs = path.resolve(opts.out);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, output, 'utf8');
  }
  process.stdout.write(output);
  process.exit(report.status === 'BLOCKED' || (opts.strict && report.status === 'ADVISORY') ? 1 : 0);
}

main();
