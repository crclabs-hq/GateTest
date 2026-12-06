#!/usr/bin/env node
'use strict';

/** GateTest Offline Observability & Audit-Log Zero-Egress/PII Posture Auditor CLI. */

const fs = require('node:fs'), path = require('node:path');
const { readTextSafe, auditObservabilityPosture, formatMarkdown, formatSarif, signDsse } = require('../src/core/observability-audit-posture');

const USAGE = [
  'Usage: gatetest-log-audit --target <path> [options]',
  '  --target <path>      File or directory containing observability configs',
  '  --format <fmt>       Output format: json (default), md, or sarif',
  '  --out <path>         Write output (or signed DSSE envelope) to file',
  '  --sign-key <pem>     Ed25519 private key PEM for DSSE v1 attestation',
  '  --allow-host <host>  Allowlisted external telemetry host (repeatable)',
  '  --strict             Exit 1 on ADVISORY findings as well as BLOCKED',
  '  -h, --help           Show this help message',
].join('\n');

const VALUE_FLAGS = Object.freeze({ '--target': 'target', '--format': 'format', '--out': 'out', '--sign-key': 'signKey' });
const FORMATS = new Set(['json', 'md', 'sarif']);
const die = (msg, code = 2) => { process.stderr.write(`[gatetest-log-audit] ${msg}\n`); process.exit(code); };
const writeOut = (targetPath, text) => { const abs = path.resolve(targetPath); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, text, 'utf8'); };

function parseArgs(argv) {
  const opts = { target: null, format: 'json', out: null, signKey: null, allowHosts: [], strict: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { opts.help = true; continue; }
    if (arg === '--strict') { opts.strict = true; continue; }
    const eq = arg.indexOf('='), flag = eq === -1 ? arg : arg.slice(0, eq);
    const val = () => (eq !== -1 ? arg.slice(eq + 1) : (i + 1 < argv.length ? argv[++i] : (() => { throw new Error(`Missing value for ${flag}`); })()));
    if (flag === '--allow-host') { opts.allowHosts.push(val()); continue; }
    const key = VALUE_FLAGS[flag];
    if (!key) throw new Error(`Unknown argument: ${arg}`);
    opts[key] = val();
  }
  if (!FORMATS.has(opts.format)) throw new Error(`Unsupported --format "${opts.format}" (expected json|md|sarif)`);
  return opts;
}

function main() {
  let opts;
  try { opts = parseArgs(process.argv.slice(2)); } catch (err) { die(`${err.message}\n${USAGE}`, 2); }
  if (opts.help) { process.stdout.write(`${USAGE}\n`); process.exit(0); }
  if (!opts.target) die(`Provide --target <path>\n${USAGE}`, 2);
  const report = auditObservabilityPosture({ target: opts.target, allowHosts: opts.allowHosts });
  let envelope = null;
  if (opts.signKey) {
    const keyRead = readTextSafe(path.resolve(opts.signKey));
    if (!keyRead.ok) die(`Signing key: ${keyRead.reason}`, 2);
    try { envelope = signDsse(report, keyRead.content); } catch (err) { die(`Signing failed: ${err.message}`, 2); }
  }
  const output = opts.format === 'md'
    ? `${formatMarkdown(report)}\n`
    : opts.format === 'sarif' ? `${JSON.stringify(formatSarif(report), null, 2)}\n` : `${JSON.stringify(envelope || report, null, 2)}\n`;
  if (opts.out) writeOut(opts.out, output);
  process.stdout.write(output);
  process.exitCode = (report.status === 'NOT CHECKED' || report.status === 'NOT_CHECKED')
    ? 2
    : (report.status === 'BLOCKED' || (opts.strict && report.status === 'ADVISORY') ? 1 : 0);
}

main();
