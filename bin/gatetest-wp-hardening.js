#!/usr/bin/env node
'use strict';
/** Offline WordPress wp-config.php & .htaccess Enterprise Hardening Auditor CLI. */
const path = require('node:path');
const { auditWordPressHardening, formatMarkdown, formatSarif, signDsse, readRegularFileNoFollow, writeTextAtomicNoFollow } = require('../src/core/wp-config-hardening-auditor');

const USAGE = [
  'Usage: gatetest-wp-hardening --target <path> [options]',
  '  --target <path>         WordPress root directory or wp-config/.htaccess file (default: .)',
  '  --format json|md|sarif  Output format (default: json)',
  '  --out <path>            Atomically write formatted output with O_NOFOLLOW',
  '  --sign-key <pem>        Ed25519 private key PEM to attach DSSE v1 attestation',
  '  --strict                Exit 1 on ADVISORY in addition to BLOCKED',
  '  -h, --help              Show this help message',
].join('\n');

const VALUE_FLAGS = Object.freeze({ '--target': 'target', '--format': 'format', '--out': 'out', '--sign-key': 'signKey' });
const VALID_FORMATS = new Set(['json', 'md', 'sarif']);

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
  if (!VALID_FORMATS.has(opts.format)) throw new Error(`Invalid --format "${opts.format}"; expected json, md, or sarif`);
  return opts;
}

function runCli(argv) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) { process.stderr.write(`[gatetest-wp-hardening] ${err.message}\n${USAGE}\n`); return 2; }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); return 0; }
  let report;
  try {
    report = auditWordPressHardening(path.resolve(opts.target));
    if (opts.signKey) {
      const keyRead = readRegularFileNoFollow(path.resolve(opts.signKey), 64 * 1024);
      if (!keyRead.ok) throw new Error(`Unable to read --sign-key: ${keyRead.reason}`);
      report.dsse = signDsse(report, keyRead.text);
    }
    const output = opts.format === 'md' ? formatMarkdown(report) : (opts.format === 'sarif' ? `${JSON.stringify(formatSarif(report), null, 2)}\n` : `${JSON.stringify(report, null, 2)}\n`);
    if (opts.out) writeTextAtomicNoFollow(path.resolve(opts.out), output);
    process.stdout.write(output);
  } catch (err) {
    process.stderr.write(`[gatetest-wp-hardening] ${err.message}\n`);
    return 2;
  }
  if (report.status === 'BLOCKED' || (opts.strict && report.status === 'ADVISORY')) return 1;
  return 0;
}

if (require.main === module) process.exitCode = runCli(process.argv.slice(2));
module.exports = { runCli, parseArgs };
