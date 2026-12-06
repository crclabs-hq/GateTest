#!/usr/bin/env node
'use strict';
/** Offline Container Runtime Hardening Auditor CLI (`gatetest-runtime-audit`). */
const {
  auditContainerRuntime, formatMarkdown, formatSarif, readBoundedNoFollow, writeNoFollow,
} = require('../src/core/container-runtime-auditor');

const USAGE = [
  'Usage: gatetest-runtime-audit [options]',
  '  --target <path>            Target file or directory to audit (default: .)',
  '  --format json|md|sarif     Output format (default: json)',
  '  --out <path>               Write formatted output to file (O_NOFOLLOW)',
  '  --sign-key <pem>           Ed25519 private key PEM to attach DSSE v1 signature',
  '  --strict                   Exit 1 on ADVISORY in addition to BLOCKED',
  '  -h, --help                 Show this help message',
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
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    const key = VALUE_FLAGS[flag];
    if (!key) throw new Error(`Unknown option: ${arg}`);
    const val = eq > 0 ? arg.slice(eq + 1) : argv[++i];
    if (!val || (eq < 0 && val.startsWith('--'))) throw new Error(`Missing value for ${flag}`);
    opts[key] = val;
  }
  if (!FORMATS.has(opts.format)) throw new Error(`Invalid --format "${opts.format}"; expected json, md, or sarif`);
  return opts;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { process.stderr.write(`[gatetest-runtime-audit] ${err.message}\n${USAGE}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  try {
    let signKeyPem = null;
    if (opts.signKey) {
      const keyRead = readBoundedNoFollow(opts.signKey, 64 * 1024);
      if (!keyRead.ok) throw new Error(`--sign-key error: ${keyRead.reason}`);
      signKeyPem = keyRead.content;
    }
    const report = auditContainerRuntime(opts.target, signKeyPem ? { signKeyPem } : {});
    const output = opts.format === 'md' ? formatMarkdown(report) : `${JSON.stringify(opts.format === 'sarif' ? formatSarif(report) : report, null, 2)}\n`;
    if (opts.out) writeNoFollow(opts.out, output);
    process.stdout.write(output);
    if (report.status === 'NOT CHECKED' || report.status === 'NOT_CHECKED') return 2;
    return (report.status === 'BLOCKED' || (report.status === 'ADVISORY' && opts.strict)) ? 1 : 0;
  } catch (err) { process.stderr.write(`[gatetest-runtime-audit] ${err && err.message ? err.message : String(err)}\n`); return 2; }
}

process.exitCode = main();
