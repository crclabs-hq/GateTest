#!/usr/bin/env node
'use strict';

/** GateTest Offline Linux Boot, GRUB, Kernel-Lockdown, SELinux & TPM Policy Auditor CLI. */

const path = require('node:path');
const {
  MAX_KEY_BYTES, auditBootKernelIntegrity, formatMarkdown, formatSarif, readFileNoFollow, writeFileAtomicNoFollow,
} = require('../src/core/boot-kernel-integrity-auditor');

const USAGE = [
  'Usage: gatetest-boot-audit --target <path> [--format json|md|sarif] [--out <path>] [--sign-key <pem>] [--strict]',
  '  --target <path>          Target file or directory to audit (default: .)',
  '  --format json|md|sarif   Output format (default: json)',
  '  --out <path>             Write formatted output atomically (refuses symlinks)',
  '  --sign-key <pem>         Ed25519 private key PEM for DSSE v1 attestation',
  '  --strict                 Exit 1 on ADVISORY in addition to BLOCKED',
  '  -h, --help               Show this help message',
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
  if (!VALID_FORMATS.has(opts.format)) throw new Error(`Unsupported --format "${opts.format}"; expected json|md|sarif`);
  return opts;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) {
    process.stderr.write(`[gatetest-boot-audit] ${err.message}\n${USAGE}\n`);
    process.exit(2);
  }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); process.exit(0); }
  let report;
  try {
    const signKeyPem = opts.signKey ? readFileNoFollow(opts.signKey, 'signing key', MAX_KEY_BYTES).content : null;
    report = auditBootKernelIntegrity(path.resolve(opts.target), { signKeyPem });
  } catch (err) {
    process.stderr.write(`[gatetest-boot-audit] ${err.message || String(err)}\n`);
    process.exit(2);
  }
  const rendered = opts.format === 'md'
    ? formatMarkdown(report)
    : `${JSON.stringify(opts.format === 'sarif' ? formatSarif(report) : report, null, 2)}\n`;
  if (opts.out) {
    try { writeFileAtomicNoFollow(path.resolve(opts.out), rendered, '--out'); } catch (err) {
      process.stderr.write(`[gatetest-boot-audit] ${err.message || String(err)}\n`);
      process.exit(2);
    }
  }
  process.stdout.write(rendered);
  process.exit(report.status === 'BLOCKED' || (report.status === 'ADVISORY' && opts.strict) ? 1 : 0);
}

main();
